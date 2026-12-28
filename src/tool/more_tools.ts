/**
 * One tool that lists, describes and runs the tools that are not in the list.
 *
 * It replaces a search step that changes the tool list afterwards, as other agents have it:
 * a changed list means a server reads the whole conversation again. The list of what is
 * reachable stands in its description, short enough that the frequent calls work at once: a
 * 4B model wrote `webfetch` with the right argument on the first try.
 *
 * A call is that tool's call: its own permission question, its own hooks and errors, and
 * everybody who looks at it sees that tool (see throughMoreTools). Models read
 * `webfetch(url)` in the list and call just that, so a direct call of a deferred name is
 * redirected here instead of failing (redirectDeferred).
 */
import { z } from "zod"
import { coerceArguments, invalidArguments, schemaOf } from "../llm/tool-call.ts"
import type { ModelProfile } from "../llm/types.ts"
import { isRecord } from "../util/record.ts"
import type { ToolDef } from "./types.ts"

export const MORE_TOOLS = "more_tools"

const MAX_SKILL_NAMES = 20
/** A foreign tool list longer than this is searched, not read */
const MAX_FOREIGN_NAMES = 20
const MAX_FOUND = 30

/** `mcp__<server>__<tool>` → the server */
export function serverOf(id: string): string | undefined {
  return /^mcp__(.+?)__/.exec(id)?.[1]
}

export interface MoreToolsInput {
  declared: readonly ToolDef<any>[]
  deferred: readonly ToolDef<any>[]
  /** Ids of alfa's own tools; the others may be many */
  builtin: ReadonlySet<string>
  profile: ModelProfile
  /** Names of the user's and the project's skills, for a request without a catalogue of them */
  ownSkills: readonly string[]
}

/**
 * Loose on purpose: `arguments` may be a JSON string, or be missing with its fields next to
 * `name`, or hold the name itself. All three were seen, and all three are clear.
 */
const Parameters = z.looseObject({
  name: z.string().optional(),
  arguments: z.unknown().optional(),
  query: z.string().optional(),
})
type Args = z.infer<typeof Parameters>

export function moreTools(input: MoreToolsInput): ToolDef<Args> {
  const { declared, deferred, profile } = input
  const tools = new Map([...declared, ...deferred].map((tool) => [tool.id, tool]))
  const { lines, searchable } = catalogue(input)
  const compact = profile === "compact"
  const list = lines.join("\n")

  return {
    id: MORE_TOOLS,
    description: compact
      ? `Runs one of these other tools. A name without arguments returns its full description.\n${list}`
      : `Runs tools that are available but not in your tool list. Look here before you say that something cannot be done.\n${list}\nGive \`name\` and \`arguments\` to run one. \`name\` alone returns its full description and parameters; read them before the first call unless the line above already says enough.${searchable ? " `query` alone lists the tools whose name or description contains it." : ""} A call goes through the same permission check as any other.`,
    parameters: Parameters,
    reaches: (id) => tools.has(id),
    rawSchema: {
      type: "object",
      properties: {
        name: { type: "string", ...(compact ? {} : { description: "Tool name from the list" }) },
        arguments: { type: "object", description: compact ? 'For example {"url": "https://example.com"}' : "The tool's own arguments" },
        ...(searchable ? { query: { type: "string", description: compact ? "Only to search the list, for example for a connected server" : "Only to search the list" } } : {}),
      },
      ...(searchable ? {} : { required: ["name"] }),
    },

    async execute(args, ctx) {
      const call = readCall(args)
      const text = (output: string) => ({ output, metadata: { truncated: false } })
      if (call.name === undefined) return text(find(deferred, call.query))
      const tool = tools.get(call.name)
      if (!tool) throw new Error(`There is no tool "${call.name}" here. You can reach: ${deferred.map((one) => one.id).join(", ")}.`)
      if (call.arguments === undefined) return text(describeTool(tool))

      const given = isRecord(call.arguments) ? coerceArguments(call.arguments, schemaOf(tool)) : call.arguments
      const parsed = tool.parameters.safeParse(given)
      if (!parsed.success) throw new Error(invalidArguments(tool, parsed.error, given))
      const result = await tool.execute(parsed.data, ctx)
      // The caller only knows that more_tools ran. See PlanNudge in todo.ts
      const extra = ctx.nudge?.(tool.id)
      return extra ? { ...result, output: `${result.output}\n\n${extra}` } : result
    },
  }
}

/** The lines about what is behind it, and whether only a search finds everything */
function catalogue({ deferred, builtin, ownSkills }: MoreToolsInput): { lines: string[]; searchable: boolean } {
  const lines: string[] = []
  const byName: string[] = []
  const servers = new Map<string, number>()
  const foreign: string[] = []
  for (const { id, catalog } of deferred) {
    const server = serverOf(id)
    if (catalog !== undefined) lines.push(catalog.replace("{own}", ownSkills.length > 0 ? `; own guides: ${ownSkills.slice(0, MAX_SKILL_NAMES).join(", ")}` : ""))
    else if (server !== undefined) servers.set(server, (servers.get(server) ?? 0) + 1)
    else if (builtin.has(id)) byName.push(id)
    else foreign.push(id)
  }
  const tooMany = foreign.length > MAX_FOREIGN_NAMES
  if (!tooMany) byName.push(...foreign)
  if (byName.length > 0) lines.push(`also ${byName.sort().join(", ")}`)
  if (tooMany) lines.push(`${foreign.length} tools of the program that runs this session, find one with query`)
  for (const [server, count] of [...servers].sort()) {
    lines.push(`mcp__${server}__*: ${count} ${count === 1 ? "tool" : "tools"} of the server ${server}, find one with query`)
  }
  return { lines, searchable: servers.size > 0 || tooMany }
}

const textOf = (tool: ToolDef<any>): string => (typeof tool.description === "function" ? tool.description() : tool.description)

function find(tools: readonly ToolDef<any>[], query: string | undefined): string {
  const wanted = query?.trim().toLowerCase() ?? ""
  const words = wanted.split(/\s+/).filter(Boolean)
  const hits = tools.filter((tool) => {
    const text = `${tool.id} ${textOf(tool)}`.toLowerCase()
    return text.includes(wanted) || words.every((word) => text.includes(word))
  })
  if (hits.length === 0) {
    const names = tools.map((tool) => tool.id)
    const shown = names.slice(0, MAX_FOUND).join(", ")
    return `No tool matches "${query}". You can reach: ${shown}${names.length > MAX_FOUND ? `, and ${names.length - MAX_FOUND} more` : ""}.`
  }
  const lines = hits.slice(0, MAX_FOUND).map((tool) => `${tool.id}: ${firstSentence(textOf(tool))}`)
  if (hits.length > MAX_FOUND) lines.push(`(${hits.length - MAX_FOUND} more: use a longer query)`)
  return lines.join("\n")
}

function firstSentence(text: string): string {
  const line = text.trim().split("\n")[0]!
  const end = /[.!?](?=\s|$)/.exec(line)
  return (end ? line.slice(0, end.index + 1) : line).slice(0, 200)
}

function describeTool(tool: ToolDef<any>): string {
  const schema: SchemaNode = schemaOf(tool)
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const parameters = Object.entries(schema.properties ?? {})
  return [
    textOf(tool),
    "",
    ...(parameters.length === 0
      ? ["Arguments: none. Run it with arguments {}."]
      : ["Arguments:", ...parameters.flatMap(([name, node]) => argument(name, node, required.has(name)))]),
  ].join("\n")
}

interface SchemaNode {
  type?: unknown
  enum?: unknown[]
  const?: unknown
  default?: unknown
  description?: unknown
  items?: SchemaNode
  properties?: Record<string, SchemaNode>
  required?: unknown
  anyOf?: SchemaNode[]
  oneOf?: SchemaNode[]
  allOf?: SchemaNode[]
}

/** One line, and the fields of an object below it: without them a list of objects can't be written */
function argument(name: string, node: SchemaNode, needed: boolean, indent = ""): string[] {
  const text = typeof node.description === "string" ? `: ${node.description}` : ""
  const usual = node.default === undefined || node.default === null ? "" : `, default ${JSON.stringify(node.default)}`
  const objects = indent.length > 6 ? [] : forms(node).flatMap((one) => (one.type === "array" && one.items ? forms(one.items) : [one])).filter((one) => one.properties)
  return [
    `${indent}${name} (${typeName(node)}, ${needed ? "needed" : "optional"}${usual})${text}`,
    ...objects.flatMap((one, at) => [
      ...(at > 0 ? [`${indent}  or`] : []),
      ...Object.entries(one.properties!).flatMap(([key, field]) => argument(key, field, Array.isArray(one.required) && one.required.includes(key), `${indent}  `)),
    ]),
  ]
}

/** What a value may look like. That it may also be null is what "optional" says */
function forms(node: SchemaNode): SchemaNode[] {
  if (node.allOf) return forms({ ...Object.assign({}, ...node.allOf), ...node, allOf: undefined })
  const branches = node.anyOf ?? node.oneOf
  return branches ? branches.flatMap(forms).filter((one) => one.type !== "null") : [node]
}

function typeName(node: SchemaNode): string {
  const names = forms(node).flatMap((one) => {
    if (one.const !== undefined) return [String(one.const)]
    if (Array.isArray(one.enum)) return one.enum.filter((value) => value !== null).map(String)
    if (one.type === "array") return [`list of ${one.items ? typeName(one.items) : "any"}`]
    const types = [one.type].flat().filter((type) => typeof type === "string" && type !== "null")
    return types.length > 0 ? types : [one.properties ? "object" : "any"]
  })
  return [...new Set(names)].join(" | ") || "any"
}

// ─────────────────────────────────────────────── The call, whatever shape it came in

export interface DeferredCall {
  /** undefined = it only asks what there is */
  name?: string
  /** undefined = it asks for the description */
  arguments?: unknown
  query?: string
}

export function readCall(input: unknown): DeferredCall {
  if (!isRecord(input)) return {}
  const { name, query, ...rest } = input
  let given = rest["arguments"]
  delete rest["arguments"]
  if (typeof given === "string") given = parseObject(given) ?? (given.trim() === "" ? undefined : given)
  if (given === null) given = undefined
  let id = typeof name === "string" ? name : undefined
  // Fields of the tool written next to its name. `query` is one of them when a name is there:
  // websearch takes one, and searching the list needs no name
  const beside = { ...rest, ...(id !== undefined && query !== undefined ? { query } : {}) }
  if (given === undefined && Object.keys(beside).length > 0) given = beside
  if (id === undefined && isRecord(given) && typeof given["name"] === "string" && query === undefined) {
    id = given["name"]
    const { name: _name, arguments: nested, ...own } = given
    given = nested !== undefined ? (typeof nested === "string" ? parseObject(nested) ?? nested : nested) : Object.keys(own).length > 0 ? own : undefined
  }
  // Copied from the list with its signature: `webfetch(url)`
  id = id?.trim().replace(/^`|`$/g, "").replace(/\(.*$/s, "")
  return {
    ...(id ? { name: id } : {}),
    ...(given !== undefined ? { arguments: given } : {}),
    ...(typeof query === "string" && !id ? { query } : {}),
  }
}

/** The tool a call really is. undefined = it is no such call, or runs nothing */
export function throughMoreTools(tool: string, input: unknown): { tool: string; input: unknown } | undefined {
  if (tool !== MORE_TOOLS) return undefined
  const call = readCall(input)
  return call.name !== undefined && call.arguments !== undefined ? { tool: call.name, input: call.arguments } : undefined
}

/**
 * A call to a name that isn't declared, as the call through more_tools that it means.
 * undefined = it can't be reached there either. See LLMRequest.redirectTool
 */
export function redirectDeferred(tools: readonly ToolDef<any>[], call: { tool: string; input: unknown }): { tool: string; input: unknown } | undefined {
  if (!tools.find((tool) => tool.id === MORE_TOOLS)?.reaches?.(call.tool)) return undefined
  const input = typeof call.input === "string" ? parseObject(call.input) ?? call.input : call.input
  return { tool: MORE_TOOLS, input: { name: call.tool, arguments: input ?? {} } }
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}
