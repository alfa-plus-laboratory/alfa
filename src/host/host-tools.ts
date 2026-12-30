/**
 * Tools that run in the host program: an MCP server without a process or an address, whose
 * messages go over the same two pipes as everything else.
 */
import { createHash } from "node:crypto"
import type { McpToolInfo } from "../mcp/client.ts"
import { toToolDefs } from "../mcp/tools.ts"
import type { ToolDef } from "../tool/types.ts"

/** A host may restart and lose the call; without a limit the turn would wait for ever */
export const HOST_CALL_TIMEOUT_MS = 10 * 60_000
const HANDSHAKE_TIMEOUT_MS = 10_000
/** Pictures of one result, base64. They are stored with the call and sent as one line */
const MAX_IMAGE_CHARS = 2_000_000

export interface HostToolsRequest {
  servers: string[]
  configs: Record<string, { timeout?: number }>
  manifests: Record<string, unknown>
}

/** Sends one JSON-RPC message to a server of the host and returns its answer */
export type HostMessenger = (server: string, message: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs: number }) => Promise<unknown>

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** Undefined = the request brings no tools of the host */
export function hostToolsRequest(request: Record<string, unknown>): HostToolsRequest | undefined {
  const servers = Array.isArray(request["sdkMcpServers"]) ? request["sdkMcpServers"].filter((one): one is string => typeof one === "string") : []
  if (servers.length === 0) return undefined
  return { servers, configs: record(request["sdkMcpServerConfigs"]) as HostToolsRequest["configs"], manifests: record(request["sdkMcpServerManifests"]) }
}

/** @param problem told about a server that can't be reached; the others still work */
export async function hostTools(request: HostToolsRequest, send: HostMessenger, problem: (server: string, why: string) => void): Promise<ToolDef<any>[]> {
  const out: ToolDef<any>[] = [], taken = new Set<string>()
  let id = 0
  for (const server of request.servers) {
    const wanted = request.configs[server]?.timeout
    const timeoutMs = typeof wanted === "number" && wanted > 0 ? wanted : HOST_CALL_TIMEOUT_MS
    const rpc = async (method: string, params: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Record<string, unknown>> => {
      const answer = record(await send(server, { jsonrpc: "2.0", id: ++id, method, params }, { timeoutMs, ...options }))
      if (answer["error"] !== undefined) throw new Error(String(record(answer["error"])["message"] ?? "the host reported an error"))
      return record(answer["result"])
    }
    try {
      const listed = record(record(request.manifests[server])["toolsListResult"])["tools"] ?? await (async () => {
        await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "alfa", version: "1" } }, { timeoutMs: HANDSHAKE_TIMEOUT_MS })
        void send(server, { jsonrpc: "2.0", method: "notifications/initialized" }, { timeoutMs: HANDSHAKE_TIMEOUT_MS }).catch(() => {})
        return (await rpc("tools/list", {}, { timeoutMs: HANDSHAKE_TIMEOUT_MS }))["tools"]
      })()
      const tools = (Array.isArray(listed) ? listed.map(record) : []).filter((one) => typeof one["name"] === "string")
      const infos = tools.map((one) => ({
        ...one, inputSchema: one["inputSchema"] ?? { type: "object", properties: {} },
        ...(record(one["_meta"])["anthropic/alwaysLoad"] === true ? { alwaysLoad: true } : {}),
      }) as unknown as McpToolInfo)
      const pictures = new Map<string, Array<{ mediaType: string; data: string }>>()
      const defs = toToolDefs(server, infos, {
        async call(name, args, options) {
          const result = await rpc("tools/call", { name, arguments: record(args) }, options)
          return { ...read(result, (images) => pictures.set(key(name, args), images)), isError: result["isError"] === true }
        },
      }, taken, true)
      out.push(...defs.map((def, at) => withPictures(def, infos[at]!.name, pictures)))
    } catch (error) {
      problem(server, error instanceof Error ? error.message : String(error))
    }
  }
  return out
}

/** Two calls with the same arguments may run at once; their pictures are the same as well */
const key = (name: string, args: unknown): string => createHash("sha256").update(`${name}\n${JSON.stringify(args)}`).digest("hex")

/** alfa reads text only. A picture in a result is still worth showing to the user */
function withPictures(def: ToolDef<any>, name: string, pictures: Map<string, unknown>): ToolDef<any> {
  return {
    ...def,
    async execute(args, ctx) {
      const result = await def.execute(args, ctx), id = key(name, args), images = pictures.get(id)
      pictures.delete(id)
      return images === undefined ? result : { ...result, metadata: { ...result.metadata, images } }
    },
  }
}

function read(result: Record<string, unknown>, keep: (images: Array<{ mediaType: string; data: string }>) => void): { text: string; nonText: number } {
  const text: string[] = [], images: Array<{ mediaType: string; data: string }> = []
  let nonText = 0, size = 0
  for (const block of (Array.isArray(result["content"]) ? result["content"] : []).map(record)) {
    const inner = block["type"] === "resource" ? record(block["resource"])["text"] : block["text"]
    if (typeof inner === "string") {
      text.push(inner)
      continue
    }
    nonText++
    text.push(`[${typeof block["type"] === "string" ? block["type"] : "unknown"} content, shown to the user only]`)
    if (block["type"] !== "image" || typeof block["data"] !== "string" || typeof block["mimeType"] !== "string") continue
    size += block["data"].length
    if (size <= MAX_IMAGE_CHARS) images.push({ mediaType: block["mimeType"], data: block["data"] })
  }
  if (text.length === 0 && result["structuredContent"] !== undefined) text.push(JSON.stringify(result["structuredContent"], null, 2))
  if (images.length > 0) keep(images)
  return { text: text.join("\n"), nonText }
}
