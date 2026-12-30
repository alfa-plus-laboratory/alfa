/**
 * A stored session as pages of stream-json records, the newest first.
 *
 * A host opens a session at its end and scrolls up. Reading everything for that would take
 * seconds and hundreds of megabytes in a long one, so messages are read one by one from the
 * end until the page is full.
 */
import { dataDir } from "../util/xdg.ts"
import { join } from "node:path"
import type { AssistantMessage, ToolPart } from "../session/schema.ts"
import type { Store } from "../session/store.ts"
import { agentTaskID, commandTaskID, messageLines, sessionUUID, toolUseID, type Line } from "./stream-json.ts"
import { outputFile } from "./stream-tasks.ts"
import { innerCall, type ToolNaming } from "./stream-tools.ts"

const DEFAULT_BYTES = 1_500_000
const MAX_BYTES = 6_000_000
/** A page of a subagent that comes along with the page its call is on */
const AGENT_BYTES = 200_000
const MAX_TEXT = 60_000
const MAX_THINKING = 8_000
const MAX_RESULT = 8_000
const MAX_INPUT = 30_000

export interface Page {
  records: Line[]
  /** Pass it back as `before` for the page in front of this one. Means nothing else */
  start: number
  size: number
  has_more: boolean
}

export interface AgentPage extends Page {
  parent_tool_use_id: string
  agent_id: string
  path: string
}

export const databasePath = (): string => join(dataDir(), "sessions.db")
export const transcriptPath = (sessionID: string): string => `${databasePath()}#${sessionUUID(sessionID)}`

export interface TranscriptOptions {
  cwd: string
  cacheInInput(message: AssistantMessage): boolean
  before?: number
  maxBytes?: number
  /** The page belongs to this call of another session */
  agent?: { parent_tool_use_id: string; agent_id: string }
}

export function readPage(store: Store, sessionID: string, options: TranscriptOptions): Page {
  const ids = store.messageIDs(sessionID)
  const end = Math.max(0, Math.min(ids.length, options.before ?? ids.length))
  const limit = Math.min(MAX_BYTES, Math.max(1, options.maxBytes ?? DEFAULT_BYTES))
  const naming = namingOf(store, sessionID, options.cwd)
  const pages: Line[][] = []
  let start = end, size = 0
  // One message is always read, however large: a page without any would be read for ever
  while (start > 0 && (size < limit || pages.length === 0)) {
    const id = ids[--start]!, info = store.getMessage(id)
    // The brief of a subagent is in the call that sent it
    if (!info || (options.agent && start === 0)) continue
    const lines = messageLines({ info, parts: store.listParts(id) }, { naming, cacheInInput: options.cacheInInput }).map((line) => shorten(line, sessionUUID(sessionID)))
      .filter((line) => !options.agent || line.type === "user" || line.type === "assistant")
      .map((line) => options.agent ? { ...line, ...options.agent } : line)
    const bytes = lines.reduce((sum, line) => sum + JSON.stringify(line).length, 0)
    if (size > 0 && size + bytes > limit) {
      start++
      break
    }
    size += bytes
    pages.push(lines)
  }
  return { records: pages.toReversed().flat(), start, size: ids.length, has_more: start > 0 }
}

function namingOf(store: Store, sessionID: string, cwd: string): ToolNaming {
  // Jobs are named in the results of calls that may stand on an earlier page
  const jobs = new Map<string, string>()
  return {
    cwd,
    taskID: (job) => jobs.get(job) ?? jobs.set(job, findJob(store, sessionID, job)).get(job),
    command: (part) => ({ id: commandTaskID(part.id), file: outputFile(part) }),
  }
}

/** The subagents whose calls are on a page, each with its newest steps */
export function agentPages(store: Store, sessionID: string, page: Page, options: Pick<TranscriptOptions, "cwd" | "cacheInInput">): AgentPage[] {
  const shown = new Set(page.records.flatMap((line) => (line["message"] as { content?: unknown } | undefined)?.content ?? []).flatMap((block) => {
    const { type, id, name } = block as { type?: string; id?: string; name?: string }
    return type === "tool_use" && name === "Agent" && id ? [id] : []
  }))
  if (shown.size === 0) return []
  return agentCalls(store, sessionID).filter((one) => shown.has(one.call)).map((one) => {
    const agent = { parent_tool_use_id: one.call, agent_id: agentTaskID(one.sessionID) }
    return { ...agent, path: transcriptPath(one.sessionID), ...readPage(store, one.sessionID, { ...options, agent, maxBytes: AGENT_BYTES }) }
  })
}

/** Which call sent out which subagent of a session */
export function agentCalls(store: Store, sessionID: string): Array<{ call: string; sessionID: string }> {
  const children = store.childSessions(sessionID)
  if (children.length === 0) return []
  const free = new Set(children)
  return store.toolParts(sessionID, ["task", "more_tools"]).flatMap((part) => {
    if (innerCall(part.tool, "input" in part.state ? part.state.input : {}).tool !== "task") return []
    const child = childOf(store, part, free)
    if (!child) return []
    free.delete(child)
    return [{ call: toolUseID(part.id), sessionID: child }]
  })
}

function childOf(store: Store, part: ToolPart, children: ReadonlySet<string>): string | undefined {
  if (!("metadata" in part.state)) return undefined
  const { session, job } = part.state.metadata as { session?: unknown; job?: unknown }
  if (typeof session === "string") return children.has(session) ? session : undefined
  // Calls from before the session was noted. The first message of a subagent has its name
  if (typeof job !== "string") return undefined
  return [...children].find((id) => store.sessionDigest(id).first.includes(JSON.stringify(job)))
}

function findJob(store: Store, sessionID: string, job: string): string {
  for (const part of store.toolParts(sessionID, ["task", "bash", "more_tools"]).toReversed()) {
    if (!("metadata" in part.state) || part.state.metadata["job"] !== job) continue
    const { session } = part.state.metadata
    return typeof session === "string" ? agentTaskID(session) : commandTaskID(part.id)
  }
  return job
}

/** Long texts are for reading, not for keeping: a page has to stay a page */
function shorten(line: Line, session: string): Line {
  const message = line["message"] as { content?: unknown } | undefined
  if (!message || !Array.isArray(message.content)) {
    return typeof message?.content === "string" ? { ...line, message: { ...message, content: cut(message.content, MAX_TEXT) } } : line
  }
  let k = 0
  const image = (block: unknown) => ({ type: "image", omitted: true, ...(picture(block) ? { ref: { s: session, u: line["uuid"], k: k++ } } : {}) })
  return { ...line, message: { ...message, content: message.content.map((block) => shortBlock(block, image)) } }
}

function shortBlock(raw: unknown, image: (block: unknown) => unknown): unknown {
  const block = raw as Record<string, unknown>
  switch (block["type"]) {
    case "text": return { ...block, text: cut(String(block["text"]), MAX_TEXT) }
    case "thinking": return { ...block, thinking: cut(String(block["thinking"]), MAX_THINKING) }
    case "image": return image(block)
    case "tool_use": return { ...block, input: cutStrings(block["input"]) }
    case "tool_result": {
      const { content } = block
      return { ...block, content: typeof content === "string" ? cut(content, MAX_RESULT) : Array.isArray(content) ? content.map((one) => {
        const { type, text } = one as { type?: string; text?: string }
        return type === "text" ? { type, text: cut(text ?? "", MAX_RESULT) } : image(one)
      }) : content }
    }
    default: return block
  }
}

/** What a page leaves out of an image, if it is one that a host can draw */
function picture(block: unknown): { mime: string; b64: string } | undefined {
  const { type, source } = block as { type?: unknown; source?: { type?: unknown; media_type?: unknown; data?: unknown } }
  const mime = String(source?.media_type)
  return type === "image" && source?.type === "base64" && /^image\/(?:png|jpeg|gif|webp)$/.test(mime) ? { mime, b64: String(source.data) } : undefined
}

/**
 * The image a `ref` on a page stands for: number `k` of those in one record, in the order
 * they stand there. undefined = the session has no such record or image.
 */
export function readImage(store: Store, sessionID: string, uuid: string, k: number, options: Pick<TranscriptOptions, "cwd" | "cacheInInput">): { mime: string; b64: string } | undefined {
  const naming = namingOf(store, sessionID, options.cwd)
  for (const id of store.messageIDs(sessionID).toReversed()) {
    const info = store.getMessage(id)
    const line = info && messageLines({ info, parts: store.listParts(id) }, { naming, cacheInInput: options.cacheInInput }).find((one) => one["uuid"] === uuid)
    if (!line) continue
    const content = (line["message"] as { content?: unknown } | undefined)?.content
    const blocks = (Array.isArray(content) ? content : []).flatMap((block) => block.type === "tool_result" && Array.isArray(block.content) ? block.content : [block])
    return blocks.flatMap((block) => picture(block) ?? [])[k]
  }
  return undefined
}

function cutStrings(value: unknown): unknown {
  if (typeof value === "string") return cut(value, MAX_INPUT)
  if (Array.isArray(value)) return value.map(cutStrings)
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, cutStrings(one)]))
  return value
}

const cut = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, max)}\n[… ${text.length - max} more characters]`

