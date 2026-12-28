/**
 * From what a model sent as a tool call to a call that runs, or to a sentence that says why
 * not.
 *
 * Small models get the idea right and the form wrong: `Read` for `read`, `"5"` for 5, a
 * trailing comma. Sent back as an error, each of those costs a round, and the answer is often
 * the same call again. What has only one possible meaning is therefore put right here.
 *
 * ★ Never guess at a value. A string that isn't closed is a call that was cut off: completing
 *   it would write half a file and report success.
 *
 * Knows nothing of the SDK, so the main loop can run a call it found in a text the same way.
 */
import { createHash } from "node:crypto"
import type { ZodError } from "zod"
import { inlineRefs, toolSchema } from "../tool/schema.ts"
import type { ToolContext, ToolDef } from "../tool/types.ts"
import { isRecord } from "../util/record.ts"

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

/**
 * Our own id for every call. A server that counts from `call_0` in each reply gives the same
 * one twice in a session, and the second result is taken for the first.
 *
 * ⚠ Nine letters and digits, no more: Mistral's chat templates refuse the whole conversation
 *   over any other form, and nobody else minds.
 */
export function newCallID(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(9)), (byte) => ALPHABET[byte % ALPHABET.length]).join("")
}

/** The same id for the same call each time, in the form above */
export function shortCallID(callID: string): string {
  return /^[A-Za-z0-9]{9}$/.test(callID) ? callID : createHash("sha256").update(callID).digest("hex").slice(0, 9)
}

// ─────────────────────────────────────────────── The tool's name

/** Names other agents use for the same thing, letters only. Models learned those first */
const TOOL_ALIASES: Record<string, string> = {
  readfile: "read", fileread: "read", viewfile: "read", openfile: "read", listdir: "read", listdirectory: "read", ls: "read",
  writefile: "write", filewrite: "write", createfile: "write", savefile: "write",
  editfile: "edit", fileedit: "edit", strreplace: "edit", searchreplace: "edit", replaceinfile: "edit",
  shell: "bash", exec: "bash", terminal: "bash", runcommand: "bash", execcommand: "bash", executecommand: "bash", runshellcommand: "bash", runterminalcmd: "bash", executebash: "bash",
  ripgrep: "grep", searchfiles: "grep", grepsearch: "grep", searchfilecontent: "grep",
  findfiles: "glob", filesearch: "glob", globfiles: "glob",
  todowrite: "todo", agent: "task",
}

const letters = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "")

export function resolveToolName(name: string, tools: readonly string[]): string | undefined {
  if (tools.includes(name)) return name
  // `functions.read` is how some formats write it, and `read<|channel|>…` a format that leaked
  const bare = name.split("<|")[0]!.trim().replace(/^(functions|tools|default_api)[.:]/, "")
  if (tools.includes(bare)) return bare
  const wanted = letters(bare)
  const same = tools.filter((one) => letters(one) === wanted)
  if (same.length === 1) return same[0]
  const alias = same.length === 0 ? TOOL_ALIASES[wanted] : undefined
  return alias !== undefined && tools.includes(alias) ? alias : undefined
}

// ─────────────────────────────────────────────── The arguments' JSON

export type ParsedArguments =
  | { ok: true; value: Record<string, unknown> }
  /** cut = it ends in the middle; otherwise it is broken in some other way */
  | { ok: false; cut: boolean; problem: string }

export function parseArguments(text: string): ParsedArguments {
  const body = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/, "$1")
  if (body === "") return { ok: true, value: {} }
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    try {
      value = new LooseParser(body).parse()
    } catch (error) {
      return { ok: false, cut: error instanceof CutOff, problem: (error as Error).message }
    }
  }
  // Encoded twice
  if (typeof value === "string" && value.trim().startsWith("{")) return parseArguments(value)
  return isRecord(value) ? { ok: true, value } : { ok: false, cut: false, problem: "expected a JSON object" }
}

class CutOff extends Error {}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", "/": "/", "\\": "\\", '"': '"', "'": "'" }

/**
 * JSON with the mistakes that have one meaning: trailing commas, single quotes, bare keys,
 * Python's literals, a line break or `\d` inside a string, braces missing at the very end.
 */
class LooseParser {
  private at = 0
  constructor(private readonly text: string) {}

  parse(): unknown {
    let value = this.value()
    // An empty object in front of the real one
    if (isRecord(value) && Object.keys(value).length === 0 && this.peek() === "{") value = this.value()
    const rest = this.text.slice(this.at)
    if (!/^[\s}\]]*(<\/[\w:]+>\s*)*$/.test(rest)) this.fail(`unexpected ${JSON.stringify(rest.trim().slice(0, 12))}`)
    return value
  }

  private peek(): string | undefined {
    while (/\s/.test(this.text[this.at] ?? "")) this.at++
    return this.text[this.at]
  }

  private fail(what: string): never {
    throw new Error(`${what} at character ${this.at + 1}`)
  }

  private value(): unknown {
    const char = this.peek()
    if (char === undefined) throw new CutOff("it ends where a value should follow")
    if (char === "{") return this.object()
    if (char === "[") return this.array()
    if (char === '"' || char === "'") return this.string(char)
    const word = /^[\w.+-]+/.exec(this.text.slice(this.at))?.[0]
    if (word === undefined) this.fail(`unexpected ${JSON.stringify(char)}`)
    this.at += word.length
    // More digits or letters could have followed
    const cut = this.at === this.text.length
    if (/^(true|True)$/.test(word)) return true
    if (/^(false|False)$/.test(word)) return false
    if (/^(null|None|undefined)$/.test(word)) return null
    if (cut) throw new CutOff("it ends in the middle of a value")
    const number = Number(word)
    if (Number.isNaN(number)) { this.at -= word.length; this.fail(`unexpected ${JSON.stringify(word)}`) }
    return number
  }

  private object(): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    this.at++
    for (;;) {
      const char = this.peek()
      if (char === "}") { this.at++; return out }
      if (char === undefined) throw new CutOff("it ends where a name should follow")
      const key = char === '"' || char === "'" ? this.string(char) : this.bareKey()
      if (this.peek() !== ":") { if (this.peek() === undefined) throw new CutOff("it ends after a name"); this.fail("expected a colon") }
      this.at++
      Object.defineProperty(out, key, { value: this.value(), enumerable: true, writable: true, configurable: true })
      if (this.end("}")) return out
    }
  }

  private array(): unknown[] {
    const out: unknown[] = []
    this.at++
    for (;;) {
      if (this.peek() === "]") { this.at++; return out }
      out.push(this.value())
      if (this.end("]")) return out
    }
  }

  /** After a complete value: the end, or a comma. Nothing at all means only braces are missing */
  private end(close: string): boolean {
    const char = this.peek()
    if (char === undefined) return true
    if (char === close) { this.at++; return true }
    if (char !== ",") this.fail(`expected a comma or ${close}`)
    this.at++
    return false
  }

  private bareKey(): string {
    const key = /^[A-Za-z_$][\w$-]*/.exec(this.text.slice(this.at))?.[0]
    if (key === undefined) this.fail(`unexpected ${JSON.stringify(this.text[this.at])}`)
    this.at += key.length
    return key
  }

  private string(quote: string): string {
    let out = ""
    for (let i = this.at + 1; i < this.text.length; i++) {
      const char = this.text[i]!
      if (char === quote) { this.at = i + 1; return out }
      if (char !== "\\") { out += char; continue }
      const next = this.text[++i]
      if (next === undefined) break
      const code = next === "u" ? /^[0-9a-fA-F]{4}/.exec(this.text.slice(i + 1, i + 5))?.[0] : undefined
      if (code) { out += String.fromCharCode(parseInt(code, 16)); i += 4 }
      // A regular expression with its backslash not doubled
      else out += ESCAPES[next] ?? `\\${next}`
    }
    throw new CutOff("it ends in the middle of a string")
  }
}

// ─────────────────────────────────────────────── The arguments' names and types

type Schema = Record<string, unknown>

/** Only for an argument that is required and missing, so nothing given is ever overwritten */
const ARGUMENT_ALIASES: Record<string, readonly string[]> = {
  filepath: ["path", "file", "filename", "targetfile", "absolutepath"],
  oldstring: ["oldstr", "oldtext", "old", "search"],
  newstring: ["newstr", "newtext", "new", "replace", "replacement"],
  command: ["cmd", "script"],
  pattern: ["query", "regex"],
  content: ["contents", "text", "filetext", "code"],
}

const schemas = new WeakMap<ToolDef<any>, Schema>()

export function schemaOf(def: ToolDef<any>): Schema {
  let schema = schemas.get(def)
  if (!schema) schemas.set(def, (schema = inlineRefs(isRecord(def.rawSchema) ? def.rawSchema : toolSchema(def.parameters))))
  return schema
}

export function coerceArguments(input: Record<string, unknown>, schema: Schema): Record<string, unknown> {
  const fixed = coerce(input, schema)
  return isRecord(fixed) ? fixed : input
}

function coerce(value: unknown, schema: Schema): unknown {
  const branches = [schema["anyOf"], schema["oneOf"]].find(Array.isArray)?.filter(isRecord) ?? [schema]
  const branch = (...types: string[]) => branches.find((one) => [one["type"]].flat().some((type) => types.includes(String(type))))
  const list = branch("array"), object = branch("object")

  if (typeof value === "string") {
    const allowed = branches.flatMap((one) => (Array.isArray(one["enum"]) ? one["enum"] : []))
    if (allowed.length > 0 && !allowed.includes(value)) {
      const same = allowed.filter((one) => typeof one === "string" && one.toLowerCase() === value.trim().toLowerCase())
      if (same.length === 1) return same[0]
    }
    if (branch("string") || allowed.includes(value)) return value
    const text = value.trim()
    if (branch("number", "integer") && /^-?\d+(\.\d+)?$/.test(text)) return Number(text)
    if (branch("boolean") && /^(true|false)$/i.test(text)) return text.toLowerCase() === "true"
    if ((list && text.startsWith("[")) || (object && text.startsWith("{"))) {
      const parsed = parseArguments(`{"value":${text}}`)
      if (parsed.ok) return coerce(parsed.value["value"], schema)
    }
  }
  if (list) {
    const items = isRecord(list["items"]) ? list["items"] : {}
    if (Array.isArray(value)) return value.map((one) => coerce(one, items))
    if (!object && value !== null && value !== undefined) return [coerce(value, items)]
  }
  return object && isRecord(value) ? coerceObject(value, object) : value
}

function coerceObject(input: Record<string, unknown>, schema: Schema): Record<string, unknown> {
  const properties = isRecord(schema["properties"]) ? schema["properties"] : {}
  const required = Array.isArray(schema["required"]) ? schema["required"] : []
  const names = Object.keys(properties)
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    const same = names.includes(key) ? [key] : names.filter((one) => letters(one) === letters(key) && !(one in input))
    const name = same.length === 1 ? same[0]! : key
    const property = properties[name]
    // What a model writes for "not given"
    if (value === null && isRecord(property) && !required.includes(name) && !takesNull(property)) continue
    out[name] = isRecord(property) ? coerce(value, property) : value
  }
  for (const name of names) {
    if (name in out || !required.includes(name)) continue
    const given = Object.keys(out).filter((one) => !names.includes(one) && ARGUMENT_ALIASES[letters(name)]?.includes(letters(one)))
    if (given.length !== 1) continue
    out[name] = coerce(out[given[0]!], isRecord(properties[name]) ? properties[name] : {})
    delete out[given[0]!]
  }
  return out
}

function takesNull(schema: Schema): boolean {
  const { type, anyOf, oneOf, enum: values } = schema
  return [type].flat().includes("null") || (Array.isArray(values) && values.includes(null))
    || [anyOf, oneOf].some((list) => Array.isArray(list) && list.some((one) => isRecord(one) && takesNull(one)))
}

// ─────────────────────────────────────────────── Both together

/** The call that was meant, or undefined if that can't be told. Its arguments may still be wrong */
export function repairCall(
  call: { tool: string; text: string },
  tools: readonly ToolDef<any>[],
  redirect?: (call: { tool: string; input: unknown }) => { tool: string; input: unknown } | undefined,
): { tool: string; input: Record<string, unknown> } | undefined {
  const parsed = parseArguments(call.text)
  if (!parsed.ok) return undefined
  let { tool } = call, input = parsed.value
  if (!tools.some((one) => one.id === tool)) {
    const other = redirect?.({ tool, input })
    if (other && isRecord(other.input)) ({ tool, input } = { tool: other.tool, input: other.input })
  }
  const name = resolveToolName(tool, tools.map((one) => one.id))
  const def = tools.find((one) => one.id === name)
  return def ? { tool: def.id, input: coerceArguments(input, schemaOf(def)) } : undefined
}

/** Why a call didn't run. **Meant for the model**: the next step has to follow from it */
export function explainBadCall(call: { tool: string; text: string }, tools: readonly ToolDef<any>[]): string {
  const name = resolveToolName(call.tool, tools.map((one) => one.id))
  if (name === undefined) return `There is no tool "${call.tool}". The tools are: ${tools.map((one) => one.id).toSorted().join(", ")}. Nothing ran.`
  const parsed = parseArguments(call.text)
  if (!parsed.ok) {
    return parsed.cut ? cutOffCall(name, call.text.length) : `${name}: the arguments are not valid JSON: ${parsed.problem}. Nothing ran; send the call again with the JSON corrected.`
  }
  const def = tools.find((one) => one.id === name)!
  const given = coerceArguments(parsed.value, schemaOf(def))
  const checked = def.parameters.safeParse(given)
  return checked.success ? `${name}: the call could not be read. Nothing ran; send it again.` : invalidArguments(def, checked.error, given)
}

/** ⚠ Without the arguments: repeating a long broken call back to the model fills the window with it */
export function cutOffCall(tool: string, length: number): string {
  const advice = tool === "write" || tool === "edit" || tool === "apply_patch"
    ? "Write the file in smaller parts: create it with the first part, then add the rest with edit."
    : "Send it again with shorter arguments."
  return `${tool}: this call was cut off after about ${length} characters, so it did NOT run and nothing changed. ${advice}`
}

/**
 * What is wrong with the arguments, for the model.
 *
 * ★ The value is looked up in what was sent: zod leaves it out of its issues, and "missing"
 *   about an argument that is there has the same call sent again.
 */
export function invalidArguments(def: ToolDef<any>, error: ZodError, input: unknown): string {
  const { properties } = schemaOf(def), known = isRecord(properties) ? Object.keys(properties) : []
  const others = isRecord(input) ? Object.keys(input).filter((key) => !known.includes(key)) : []
  const parts = error.issues.slice(0, 4).map((issue) => {
    const field = issue.path.join(".") || "arguments"
    const value = issue.path.reduce<unknown>((at, key) => (at !== null && typeof at === "object" ? (at as Record<PropertyKey, unknown>)[key] : undefined), input)
    if (value === undefined) return `${field} is missing${issue.path.length === 1 && others.length > 0 ? ` (you sent ${others.slice(0, 4).join(", ")})` : ""}`
    if (issue.code === "invalid_type") return `${field} must be ${EXPECTED[issue.expected] ?? issue.expected}, not ${valueName(value)}`
    if (issue.code === "invalid_value") return `${field} must be one of ${issue.values.map(String).join(", ")}, not ${valueName(value)}`
    return `${field}: ${issue.message}`
  })
  return `${def.id} did not run: ${parts.join("; ")}. Send the call again with that corrected.`
}

const EXPECTED: Record<string, string> = { string: "a string", number: "a number", int: "a whole number", boolean: "true or false", array: "a list", object: "an object", record: "an object" }

function valueName(value: unknown): string {
  if (Array.isArray(value)) return "a list"
  if (isRecord(value)) return "an object"
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

/**
 * Run one call and return what the model reads. Checks the arguments itself: whoever parsed
 * them before, a `{}` that slips through would reach tools that each fail in their own way.
 */
export async function runTool(
  def: ToolDef<any>,
  input: unknown,
  makeContext: () => ToolContext,
): Promise<string> {
  // Nobody checks an MCP schema on our side, so its types are put right in every case
  const given = def.rawSchema !== undefined && isRecord(input) ? coerceArguments(input, schemaOf(def)) : input
  let parsed = def.parameters.safeParse(given)
  if (!parsed.success && isRecord(input)) parsed = def.parameters.safeParse(coerceArguments(input, schemaOf(def)))
  if (!parsed.success) throw new Error(invalidArguments(def, parsed.error, input))

  const ctx = makeContext()
  // The SDK still executes calls it had buffered when the step was given up. Nothing
  // may run after the loop has recorded that it didn't
  ctx.abortSignal.throwIfAborted()
  const result = await def.execute(parsed.data, ctx)
  // Only output goes back to the model. metadata is for the UI and storage and
  // burns no tokens.
  //
  // ⚠ But metadata must be **sent on**, not thrown away once computed. The SDK's
  //   tool-result event carries only output; diff / exitCode /
  //   outputPath all live here. The direct consequence of dropping it: edit's diff
  //   can never be printed — and edit being allowed by default was bought on the
  //   premise that "what changed is visible right there"; without the diff that
  //   default no longer holds.
  ctx.metadata(result.metadata)
  // Appended as the result is produced, so it is stored this way too: history stays
  // append-only. See PlanNudge in tool/todo.ts for why it rides here
  const extra = ctx.nudge?.(def.id)
  return extra ? `${result.output}\n\n${extra}` : result.output
}
