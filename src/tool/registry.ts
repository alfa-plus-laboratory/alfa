/**
 * Tool registry.
 *
 * Deliberately kept pure: **no** conversion to AI SDK shapes here. The plan originally put
 * toAiSdkTools() in this file, but that would make src/tool depend on "ai", which clashes
 * with the boundary "the tool layer doesn't know the SDK". The conversion lives in
 * src/llm/adapt-tools.ts — the LLM layer knows both sides, so it is the only place that
 * should carry the translation job.
 */
import type { ToolEvent } from "../extension/api.ts"
import { fitLines, resultTokens, saveOutput } from "./fit.ts"
import { limitsOf } from "./present.ts"
import type { ToolContext, ToolDef, ToolResult } from "./types.ts"
import { BOUNDARY_END, inspectLocalText, LOCAL_SOURCES } from "./untrusted.ts"

/**
 * Applied here rather than inside each tool, so that a tool marked `outputSource` can't
 * forget one of its return paths (bash alone has four). The warning goes behind the text: a
 * small model that read it first had forgotten it at the end of the output.
 */
function flagOutput(result: ToolResult, source: NonNullable<ToolDef["outputSource"]>): ToolResult {
  const warning = inspectLocalText(result.output, LOCAL_SOURCES[source])
  return warning.length === 0 ? result : { ...result, output: [result.output, ...warning].join("\n") }
}

/** Room for the line that says what was cut, with its path */
const NOTICE_TOKENS = 120

/**
 * No single result may take more of the window than its share (ContextLimits.toolResultTokens),
 * whatever the tool: built in, from an MCP server or from an extension. The built-in ones
 * keep below it themselves and know better what to leave out; this is for the rest.
 *
 * What was cut is kept in a file, because asking a second time can be expensive, or give
 * something else.
 */
export function limitOutput(def: Pick<ToolDef, "id" | "keep">, result: ToolResult, ctx: ToolContext): ToolResult {
  const cap = limitsOf(ctx).toolResultTokens
  const keep = def.keep ?? "start"
  // The end of an envelope says that the text was not from the user. It has to survive
  const end = keep === "start" ? result.output.lastIndexOf(BOUNDARY_END) : -1
  const body = end < 0 ? result.output : result.output.slice(0, end), closing = end < 0 ? "" : result.output.slice(end)
  if (result.output.length <= cap || resultTokens(result.output) <= cap) return result
  const fitted = fitLines(body, Math.max(200, cap - NOTICE_TOKENS - resultTokens(closing)), keep)
  if (!fitted) return result
  const saved = typeof result.metadata["outputPath"] === "string" ? result.metadata["outputPath"] : saveOutput(`tool_${ctx.callID ?? def.id}`, result.output)
  const part = fitted.partLine
    ? `only the ${keep} of one very long line is here`
    : `the ${keep === "start" ? "first" : "last"} ${fitted.kept} of ${fitted.total} lines are here`
  const notice = `(Cut to fit: ${part}. ${saved ? `The whole text is in ${saved}: search it with grep, or ask for a smaller part.` : "Ask for a smaller part."})`
  return {
    ...result,
    output: (keep === "start" ? [fitted.text, ...(closing ? [closing] : []), notice] : [notice, fitted.text]).join("\n"),
    metadata: { ...result.metadata, truncated: true, ...(saved ? { outputPath: saved } : {}) },
  }
}

/** The same for a tool that isn't registered here, such as an MCP server's */
export function withLimit(def: ToolDef<any>): ToolDef<any> {
  return { ...def, execute: async (input, context) => limitOutput(def, await def.execute(input, context), context) }
}

export class ToolRegistry {
  private hooks = { before: [] as Array<(event: ToolEvent) => void | Promise<void>>, after: [] as Array<(event: ToolEvent) => void | Promise<void>> }
  onTool(phase: "before" | "after", listener: (event: ToolEvent) => void | Promise<void>): void { this.hooks[phase].push(listener) }
  private tools = new Map<string, ToolDef<any>>()

  register(def: ToolDef<any>): this {
    if (this.tools.has(def.id)) throw new Error(`Tool "${def.id}" is already registered`)
    this.tools.set(def.id, { ...def, execute: async (input, context) => {
      const event: ToolEvent = { tool: def.id, input, context }
      try {
        for (const hook of this.hooks.before) await hook(event)
        event.result = limitOutput(def, await def.execute(input, context), context)
        if (def.outputSource) event.result = flagOutput(event.result, def.outputSource)
        return event.result
      } catch (error) { event.error = error; throw error }
      // After-hook errors are swallowed: an observer must not turn a side effect that
      // already happened into a failure and invite a retry.
      finally { for (const hook of this.hooks.after) { try { await hook(event) } catch { /* see above */ } } }
    } })
    return this
  }

  get(id: string): ToolDef<any> | undefined {
    return this.tools.get(id)
  }

  has(id: string): boolean {
    return this.tools.has(id)
  }

  /**
   * Returned in lexicographic id order.
   *
   * ⚠ Sorting is not fastidiousness: tool definitions are the earliest cache prefix after
   *   the system prompt, and if the order jitters, the whole prompt cache misses. Map's
   *   insertion order shifts whenever the registration code changes, so it must be sorted.
   */
  list(): ToolDef<any>[] {
    return [...this.tools.values()].toSorted((a, b) => a.id.localeCompare(b.id))
  }

  ids(): string[] {
    return this.list().map((t) => t.id)
  }
}
