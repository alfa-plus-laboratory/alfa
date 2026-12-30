/**
 * Tool calls a model wrote as text.
 *
 * A server turns the model's own markup into tool calls. When its parser is missing, or the
 * model leaves out the opening tag, the markup arrives as the answer: the turn is over,
 * nothing ran, and what the user sees looks like a call.
 *
 * ★ Only finds and reads them. Whether one may run is decided by the caller, and the answer
 *   depends on `alone`: markup next to other text may be a quotation from a file, or an
 *   explanation of the very syntax, and running it would let a file give orders.
 */
import type { ToolDef } from "../tool/types.ts"
import type { LLMRequest } from "./types.ts"
import { coerceArguments, parseArguments, resolveToolName, schemaOf } from "./tool-call.ts"

export interface LeakedCall {
  /** The declared tool's id */
  tool: string
  input: Record<string, unknown>
  /** The arguments are complete and fit the tool */
  valid: boolean
}

export interface LeakedCalls {
  /** In the order they were written. Only calls that name a declared tool */
  calls: LeakedCall[]
  /** The reply's text is these calls and nothing else */
  alone: boolean
  /** They are in the thinking, and the text has none */
  inThinking: boolean
}

interface Found { from: number; to: number; name: string; input: Record<string, unknown> | undefined }

/**
 * undefined = there is no tool call in it
 *
 * @param redirect as in the request: a call of a tool that is only reachable through another
 */
export function findLeakedCalls(reply: { text: string; thinking?: string }, tools: readonly ToolDef<any>[], redirect?: LLMRequest["redirectTool"]): LeakedCalls | undefined {
  const inText = find(reply.text, tools, redirect)
  if (inText.calls.length > 0) return { ...inText, inThinking: false }
  const inThinking = find(reply.thinking ?? "", tools, redirect)
  return inThinking.calls.length > 0 ? { calls: inThinking.calls, alone: false, inThinking: true } : undefined
}

function find(text: string, tools: readonly ToolDef<any>[], redirect: LLMRequest["redirectTool"]): { calls: LeakedCall[]; alone: boolean } {
  const names = tools.map((one) => one.id)
  const calls: LeakedCall[] = []
  let rest = "", at = 0
  for (const found of scan(text)) {
    let id = resolveToolName(found.name, names), given = found.input ?? {}
    if (id === undefined) {
      const other = redirect?.({ tool: found.name, input: given })
      if (!other) continue
      id = other.tool
      given = other.input as Record<string, unknown>
    }
    const def = tools.find((one) => one.id === id)!
    const input = coerceArguments(given, schemaOf(def))
    calls.push({ tool: id, input, valid: found.input !== undefined && def.parameters.safeParse(input).success })
    rest += text.slice(at, found.from)
    at = found.to
  }
  rest += text.slice(at)
  return { calls, alone: calls.length > 0 && rest.replace(LEFTOVERS, "").trim() === "" }
}

/** Tags around the calls that carry nothing themselves */
const LEFTOVERS = /<\/?(tool_calls?|function_calls?|minimax:tool_call)>|\[\/?TOOL_CALLS\]|<\|(start|channel|end|call|return|tool_calls?_(section_)?(begin|end))\|>|<\/s>|<\|im_end\|>/g

/** Every call in the text, whichever markup it is in, without overlaps */
function scan(text: string): Found[] {
  if (!/[<[{]/.test(text)) return []
  const found = [...xmlFunctions(text), ...invokes(text), ...keyValues(text), ...jsonCalls(text), ...bracketCalls(text), ...harmony(text)]
    .toSorted((a, b) => a.from - b.from || b.to - a.to)
  const out: Found[] = []
  for (const one of found) if (one.from >= (out.at(-1)?.to ?? 0)) out.push(one)
  return out
}

/** Qwen: `<function=read><parameter=path>\nvalue\n</parameter></function>` */
function* xmlFunctions(text: string): Generator<Found> {
  for (const open of text.matchAll(/<function=([\w.:-]+)>/g)) yield tagged(text, open, "</function>", /<parameter=([\w.-]+)>/g, "</parameter>")
}

/** MiniMax and others: `<invoke name="read"><parameter name="path">value</parameter></invoke>` */
function* invokes(text: string): Generator<Found> {
  for (const open of text.matchAll(/<invoke name="([\w.:-]+)">/g)) yield tagged(text, open, "</invoke>", /<parameter name="([\w.-]+)"[^>]*>/g, "</parameter>")
}

function tagged(text: string, open: RegExpExecArray, close: string, argument: RegExp, closeArgument: string): Found {
  const start = open.index + open[0].length
  const input: Record<string, unknown> = {}
  let whole = true, at = start
  for (;;) {
    const end = text.indexOf(close, at)
    argument.lastIndex = at
    const next = argument.exec(text)
    // A value may contain the closing tag of the whole call, so go from value to value
    if (!next || (end >= 0 && next.index > end)) return { from: open.index, to: end < 0 ? text.length : end + close.length, name: open[1]!, input: whole && end >= 0 ? input : undefined }
    const from = next.index + next[0].length, to = text.indexOf(closeArgument, from)
    if (to < 0) { whole = false; at = text.length } else {
      // One line break on each side belongs to the markup, further ones to the value
      input[next[1]!] = text.slice(from, to).replace(/^\n/, "").replace(/\n$/, "")
      at = to + closeArgument.length
    }
  }
}

/** GLM: `<tool_call>read\n<arg_key>path</arg_key>\n<arg_value>value</arg_value></tool_call>` */
function* keyValues(text: string): Generator<Found> {
  for (const open of text.matchAll(/<tool_call>\s*([\w.:-]+)\s*(?=<arg_key>|<\/tool_call>)/g)) {
    const end = text.indexOf("</tool_call>", open.index), body = text.slice(open.index, end < 0 ? undefined : end)
    const input: Record<string, unknown> = {}
    for (const pair of body.matchAll(/<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g)) input[pair[1]!.trim()] = pair[2]!
    yield { from: open.index, to: end < 0 ? text.length : end + "</tool_call>".length, name: open[1]!, input: end < 0 ? undefined : input }
  }
}

/** Hermes and most others: `{"name": "read", "arguments": {…}}`, in a tag, in a list, or bare */
function* jsonCalls(text: string): Generator<Found> {
  for (const open of text.matchAll(/(<tool_call>\s*|\[TOOL_CALLS\]\s*)?(\[\s*)?\{\s*"(?:name|function|arguments|parameters|type)"\s*:/g)) {
    const from = open.index, start = text.indexOf("{", from + (open[1]?.length ?? 0) + (open[2]?.length ?? 0))
    const end = closing(text, start)
    const parsed = parseArguments(text.slice(start, end ?? undefined))
    // Cut off, so the arguments are gone. The name is enough to ask for the call again
    const name = parsed.ok ? (parsed.value["name"] ?? parsed.value["function"]) : /"(?:name|function)"\s*:\s*"([\w.:-]+)"/.exec(text.slice(start))?.[1]
    if (typeof name !== "string") {
      const inner = parsed.ok ? parsed.value["function"] : undefined
      if (typeof inner === "object" && inner !== null && "name" in inner && typeof inner.name === "string") yield { from, to: listEnd(text, end), name: inner.name, input: argumentsOf(inner as Record<string, unknown>) }
      continue
    }
    if (parsed.ok && !("arguments" in parsed.value) && !("parameters" in parsed.value)) continue
    yield { from, to: listEnd(text, end), name, input: parsed.ok ? argumentsOf(parsed.value) : undefined }
  }
}

/** The bracket or comma of a list of calls belongs to them */
function listEnd(text: string, end: number | undefined): number {
  return end === undefined ? text.length : end + (/^\s*[\],]/.exec(text.slice(end))?.[0].length ?? 0)
}

function argumentsOf(call: Record<string, unknown>): Record<string, unknown> | undefined {
  const given = call["arguments"] ?? call["parameters"] ?? {}
  const parsed = parseArguments(typeof given === "string" ? given : JSON.stringify(given))
  return parsed.ok ? parsed.value : undefined
}

/** Mistral: `[TOOL_CALLS]read[ARGS]{…}` and `[TOOL_CALLS]read{…}` */
function* bracketCalls(text: string): Generator<Found> {
  for (const open of text.matchAll(/\[TOOL_CALLS\]\s*([\w.:-]+)(?:\[CALL_ID\]\w+)?(?:\[ARGS\])?\s*(?=\{)/g)) yield following(text, open)
}

/** gpt-oss: `<|channel|>commentary to=functions.read <|constrain|>json<|message|>{…}<|call|>` */
function* harmony(text: string): Generator<Found> {
  for (const open of text.matchAll(/(?:<\|channel\|>)?(?:commentary|analysis)?\s*to=functions\.([\w-]+)[^{]*?<\|message\|>\s*(?=\{)/g)) yield following(text, open)
}

function following(text: string, open: RegExpExecArray): Found {
  const start = open.index + open[0].length, end = closing(text, start)
  const parsed = end === undefined ? undefined : parseArguments(text.slice(start, end))
  return { from: open.index, to: end ?? text.length, name: open[1]!, input: parsed?.ok ? parsed.value : undefined }
}

/** Behind the brace that closes the one at `start`; undefined = there is none */
function closing(text: string, start: number): number | undefined {
  let depth = 0, quoted = false
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === "\\") i++
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = true
    else if (char === "{") depth++
    else if (char === "}" && --depth === 0) return i + 1
  }
  return undefined
}
