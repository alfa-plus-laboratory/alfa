/**
 * The translation layer from ToolDef to the AI SDK's ToolSet.
 *
 * This is the **only** place that knows both sides. src/tool doesn't know the SDK, and
 * neither does src/agent, so the cost of switching SDKs (or dropping the SDK some day)
 * is locked inside this one file.
 * Native apply_patch is opt-in at the Responses profile boundary. Its structured output
 * belongs to the wire protocol; the executor and stored tool result stay SDK-independent.
 */
import { jsonSchema, tool, type ToolSet } from "ai"
import { openai } from "@ai-sdk/openai"
import { plainSchema } from "../mcp/schema.ts"
import type { ToolContext, ToolDef } from "../tool/types.ts"
import { runTool } from "./tool-call.ts"

export interface AdaptOptions {
  tools: ToolDef<any>[]
  makeToolContext(call: { callID: string; abortSignal: AbortSignal }): ToolContext
  nativeApplyPatch?: boolean
  /**
   * Declare the tools, but let none of them run. The last step of a turn asks for text only;
   * taking the tools out of that request, or changing the choice of tools, would make every
   * server read the whole conversation again. Anthropic also refuses a history with tool calls
   * in it when no tools are declared.
   */
  noToolCalls?: boolean
  /** See ResolvedModel.plainSchemas */
  plainSchemas?: boolean
}

const NO_TOOLS_NOW = "No tool runs on this step. Answer with text only."

export function adaptTools(options: AdaptOptions): ToolSet {
  const entries = options.tools
    // ⚠ Must be sorted. Tool definitions are the earliest part of the cache prefix after
    //   the system prompt; an order that shifts with the registration code means the
    //   prompt cache always misses.
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map((def) => {
      const execute = async (input: unknown, { toolCallId, abortSignal }: { toolCallId: string; abortSignal?: AbortSignal }) => {
        if (options.noToolCalls) throw new Error(NO_TOOLS_NOW)
        return await runTool(def, input, () => options.makeToolContext({ callID: toolCallId, abortSignal: abortSignal ?? new AbortController().signal }))
      }
      if (options.nativeApplyPatch && def.id === "apply_patch") {
        return [def.id, openai.tools.applyPatch({ execute: async (input, context) => ({ status: "completed" as const, output: await execute(input, context) }) })] as const
      }
      return [def.id, tool({
        description: typeof def.description === "function" ? def.description() : def.description,
        // MCP schemas bypass the lossy zod round trip, and our own go out trimmed
        // (tool/schema.ts). Either way `parameters` is what the arguments are checked with.
        inputSchema: def.rawSchema === undefined ? (def.parameters as never) : (jsonSchema((options.plainSchemas ? plainSchema(def.rawSchema) : def.rawSchema) as never, { validate: (value) => {
          const parsed = def.parameters.safeParse(value)
          return parsed.success ? { success: true, value: parsed.data } : { success: false, error: parsed.error }
        } }) as never),
        execute,
      })] as const
    })

  return Object.fromEntries(entries)
}
