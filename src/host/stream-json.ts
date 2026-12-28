/**
 * What is stored, in the line shapes of Claude Code's stream-json: the protocol the programs
 * that drive a coding agent already speak.
 *
 * ★ Every id is derived from the id of the stored part, nothing is made up per line. A host
 *   shows the live stream and later reads the same conversation back from history; it tells
 *   what it already has by uuid. The live stream and the transcript therefore both go
 *   through the functions here. A server's own tool call ids don't do either: many send
 *   `call_0` in every reply.
 */
import { createHash } from "node:crypto"
import type { AssistantMessage, CompactPart, MessageWithParts, Part, ReasoningPart, TextPart, Tokens, ToolPart, UserMessage } from "../session/schema.ts"
import { wireResult, wireTool, type ToolNaming } from "./stream-tools.ts"

export type Line = { type: string } & Record<string, unknown>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const digest = (seed: string): string => createHash("sha256").update(seed).digest("hex")

export const isUUID = (text: string): boolean => UUID.test(text)

/** The same UUID for the same seed, always */
export function wireUUID(seed: string): string {
  const hex = digest(seed)
  // The version and variant bits of a name-based UUID: some hosts validate them
  const variant = "89ab"[Number.parseInt(hex[16]!, 16) & 3]
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** Sessions from before ids were UUIDs keep theirs; a host sees this one */
export const sessionUUID = (id: string): string => isUUID(id) ? id.toLowerCase() : wireUUID(id)
export const toolUseID = (partID: string): string => `toolu_${digest(partID).slice(0, 24)}`
/** `a…` a subagent, `b…` a command: hosts tell them apart by the first letter */
export const agentTaskID = (sessionID: string): string => `a${digest(sessionID).slice(0, 16)}`
export const commandTaskID = (seed: string): string => `b${digest(seed).slice(0, 8)}`
/** The host's own id where it gave one, or its message stays "sending" for ever */
export const userUUID = (message: UserMessage): string => message.clientID ?? wireUUID(message.id)
export const resultUUID = (part: ToolPart): string => wireUUID(`${part.id}:result`)
export const errorUUID = (message: AssistantMessage): string => wireUUID(`${message.id}:error`)

export interface WireUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

/** @param cacheInInput see ModelInfo.cacheInInput. A host adds the four numbers up */
export function wireUsage(tokens: Tokens | undefined, cacheInInput: boolean): WireUsage {
  const read = tokens?.cache.read ?? 0, write = tokens?.cache.write ?? 0
  return {
    input_tokens: Math.max(0, (tokens?.input ?? 0) - (cacheInInput ? read + write : 0)),
    output_tokens: tokens?.output ?? 0,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
  }
}

export interface MessageFrame {
  naming: ToolNaming
  /** Whether a model's reported input includes its cached part */
  cacheInInput(message: AssistantMessage): boolean
}

const iso = (time: number): string => new Date(time).toISOString()

/** A finished block of an answer. Undefined = nothing worth a line (an empty block) */
export function blockLine(message: AssistantMessage, part: TextPart | ReasoningPart | ToolPart, usage: WireUsage, naming: ToolNaming): Line | undefined {
  let content: Record<string, unknown>, at = part.timeCreated
  if (part.type === "tool") {
    if (part.state.status === "pending") return undefined
    const { name, input } = wireTool(part.tool, part.state.input, naming)
    content = { type: "tool_use", id: toolUseID(part.id), name, input }
    at = part.state.time.start
  } else {
    if (part.text.trim().length === 0) return undefined
    content = part.type === "text" ? { type: "text", text: part.text } : { type: "thinking", thinking: part.text }
    at = part.time?.end ?? at
  }
  return {
    type: "assistant", uuid: wireUUID(part.id), parent_tool_use_id: null, timestamp: iso(at),
    message: { id: message.id, type: "message", role: "assistant", model: `${message.providerID}/${message.modelID}`, content: [content], usage },
  }
}

/** Undefined while the call is running */
export function toolResultLine(part: ToolPart, naming: ToolNaming): Line | undefined {
  const result = wireResult(part, naming)
  if (!result || !("time" in part.state) || !("end" in part.state.time)) return undefined
  const content = result.images?.length
    ? [{ type: "text", text: result.text }, ...result.images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } }))]
    : result.text
  return {
    type: "user", uuid: resultUUID(part), parent_tool_use_id: null, timestamp: iso(part.state.time.end),
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseID(part.id), content, ...(result.isError ? { is_error: true } : {}) }] },
  }
}

/** What the user typed, without what was put in front of it for the model. Undefined = not typed by anyone */
export function typedContent(parts: readonly Part[]): Array<Record<string, unknown>> | undefined {
  const text = parts.filter((part): part is TextPart => part.type === "text" && !part.synthetic)
  const files = parts.filter((part) => part.type === "file")
  if (!text.some((part) => part.text.length > 0) && files.length === 0) return undefined
  return [
    ...files.map((part) => {
      const match = /^data:([^;,]+);base64,(.*)$/s.exec(part.url)
      return match ? { type: "image", source: { type: "base64", media_type: match[1]!, data: match[2]! } } : { type: "image", omitted: true }
    }),
    ...text.filter((part) => part.text.length > 0).map((part) => ({ type: "text", text: part.text })),
  ]
}

export function userLine(message: UserMessage, content: string | Array<Record<string, unknown>>): Line {
  return { type: "user", uuid: userUUID(message), parent_tool_use_id: null, timestamp: iso(message.timeCreated), message: { role: "user", content } }
}

/** Text for the model that nobody typed: a note, another agent's message */
export const syntheticText = (parts: readonly Part[]): string =>
  parts.flatMap((part) => part.type === "text" && part.synthetic ? [part.text] : []).join("\n\n")

export const compactPart = (parts: readonly Part[]): CompactPart | undefined => parts.find((part) => part.type === "compact")

/** A finished subagent's report */
export function reportOf(parts: readonly Part[]): NonNullable<TextPart["report"]> | undefined {
  const stored = parts.find((part): part is TextPart => part.type === "text" && part.report !== undefined)?.report
  if (stored) return stored
  // From before 0.20 it stands between the two paragraphs written around it
  const old = /Automated message, not from the user\. Subagent "([^"]+)" has finished\.[^\n]*\n\n([\s\S]*)\n\n/.exec(syntheticText(parts))
  return old ? { job: old[1]!, text: old[2]! } : undefined
}

/** The form in which hosts find a report. The indentation keeps it from closing the tag */
export function handBack(taskID: string, report: string): string {
  return `Another session sent a message:\n<agent-message from="${taskID}">\n[Subagent hand-back] The subagent has finished. The report follows:\n${report.split("\n").map((line) => `  ${line}`).join("\n")}\n</agent-message>`
}

// ─────────────────────────────────────────────── Errors

/** Names a host knows, and three of the kind only a local server has */
const KINDS = [
  "authentication_failed", "billing_error", "model_not_found", "rate_limit", "overloaded", "server_error",
  "invalid_request", "max_output_tokens", "unknown", "endpoint_unreachable", "model_loading", "context_overflow",
] as const
export type ErrorKind = (typeof KINDS)[number]

/**
 * @param error.kind what the layer that saw the failure says it was. What a server wrote can
 *   say more, and is all there is in a transcript from before kinds were stored. Never read
 *   alfa's own sentences here: they are translated, and they change
 */
export function errorKind(error: { name?: string; message: string; statusCode?: unknown; kind?: string }): ErrorKind {
  const { message } = error
  const known = (KINDS as readonly string[]).includes(error.kind ?? "") ? error.kind as ErrorKind : undefined
  // These two only say who was at fault. The text may say more: a model that isn't there
  if (known && !["unknown", "invalid_request", "server_error"].includes(known)) return known
  const status = typeof error.statusCode === "number" ? error.statusCode : Number(/\b(?:HTTP|status(?: code)?|error)[ :]*([45]\d\d)\b/i.exec(message)?.[1] ?? 0)
  const says = (pattern: RegExp) => pattern.test(message)
  if (error.name === "ContextOverflowError" || says(/context (?:length|window|size)|maximum context|exceeds? the (?:available )?context|too many tokens|prompt is too long/i)) return "context_overflow"
  if (says(/loading (?:the )?model|model is (?:still |currently )?loading/i)) return "model_loading"
  if (says(/insufficient (?:quota|balance|credit|funds)|billing|payment required|exceeded your current quota/i) || status === 402) return "billing_error"
  if (status === 401 || status === 403 || error.name === "NoCredentialsError" || says(/unauthori[sz]ed|invalid (?:api|x-api|authentication)[ -]?key|authentication|incorrect api key|no credentials/i)) return "authentication_failed"
  if (error.name === "UnknownModelError" || says(/model\b.{0,120}\b(?:not (?:found|exist|available|supported)|does not exist|unknown)|(?:no such|unknown|invalid) model/i)) return "model_not_found"
  if (status === 429 || says(/rate[ _-]?limit|too many requests/i)) return "rate_limit"
  if (error.name === "EndpointUnreachableError") return "endpoint_unreachable"
  if (says(/ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN|ConnectionRefused|unable to connect|cannot connect|fetch failed|connection (?:refused|closed|error)|socket|certificate|getaddrinfo|typo in the url/i)) return "endpoint_unreachable"
  if (status === 529 || status === 503 || says(/overloaded|service unavailable/i)) return "overloaded"
  if (status >= 500 || says(/internal server error|bad gateway/i)) return "server_error"
  if (status >= 400 || says(/invalid request|bad request/i)) return "invalid_request"
  return known ?? (error.kind === "timeout" ? "server_error" : "unknown")
}

export function errorLine(uuid: string, kind: ErrorKind, text: string, time: number): Line {
  return {
    type: "assistant", uuid, parent_tool_use_id: null, timestamp: iso(time), error: kind, isApiErrorMessage: true,
    message: { id: uuid, type: "message", role: "assistant", model: "<synthetic>", content: [{ type: "text", text }], usage: wireUsage(undefined, false) },
  }
}

// ─────────────────────────────────────────────── History

/** Everything a stored message is on the wire, in the order the live stream sent it */
export function messageLines({ info, parts }: MessageWithParts, frame: MessageFrame): Line[] {
  if (info.role === "user") return userLines(info, parts, frame)
  const finish = parts.findLast((part) => part.type === "step-finish")
  const usage = wireUsage(finish?.type === "step-finish" ? finish.tokens : info.tokens, frame.cacheInInput(info))
  const lines: Line[] = [], results: Line[] = []
  for (const part of parts) {
    if (part.type !== "text" && part.type !== "reasoning" && part.type !== "tool") continue
    const block = blockLine(info, part, usage, frame.naming)
    if (block) lines.push(block)
    const result = part.type === "tool" ? toolResultLine(part, frame.naming) : undefined
    if (result) results.push(result)
  }
  lines.push(...results.toSorted((a, b) => String(a["timestamp"]).localeCompare(String(b["timestamp"]))))
  if (info.error) lines.push(errorLine(errorUUID(info), errorKind(info.error), info.error.message, info.timeCompleted ?? info.timeCreated))
  return lines
}

function userLines(info: UserMessage, parts: readonly Part[], { naming }: MessageFrame): Line[] {
  const lines: Line[] = [], timestamp = iso(info.timeCreated)
  const compact = compactPart(parts)
  if (compact) {
    lines.push(
      { type: "system", subtype: "compact_boundary", uuid: wireUUID(compact.id), timestamp, compactMetadata: { ...(compact.tokensBefore > 0 ? { preTokens: compact.tokensBefore } : {}) } },
      { ...userLine(info, compact.text), isCompactSummary: true },
    )
  }
  const typed = typedContent(parts)
  if (typed) lines.push(userLine(info, typed))
  else if (!compact) {
    const done = reportOf(parts)
    lines.push({ ...userLine(info, done ? handBack(naming.taskID?.(done.job) ?? done.job, done.text) : syntheticText(parts)), isMeta: true })
  }
  return lines
}

// ─────────────────────────────────────────────── Size

/**
 * A host reads lines up to 8 MB and throws longer ones away; with a permission request in it
 * that means a refusal nobody gave.
 */
const MAX_LINE = 7_000_000
const LONG_TEXT = 100_000

/** One compact JSON line, `type` first */
export function encodeLine(line: Line): string {
  const text = JSON.stringify(line)
  // Characters, while the cap is in bytes: only a line near it is worth counting exactly
  if (text.length * 3 < MAX_LINE || Buffer.byteLength(text) < MAX_LINE) return text
  return JSON.stringify(line, (_key, value: unknown) => {
    // Half a picture is no picture
    if (value !== null && typeof value === "object" && (value as { type?: unknown }).type === "image") return { type: "image", omitted: true }
    if (typeof value !== "string" || value.length <= LONG_TEXT) return value
    return `${value.slice(0, LONG_TEXT)}\n[… ${value.length - LONG_TEXT} more characters]`
  })
}
