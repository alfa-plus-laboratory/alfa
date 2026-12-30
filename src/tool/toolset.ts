/**
 * Which tools one agent gets.
 *
 * Every tool costs its description and schema in every request, and a small model chooses
 * worse the more there are. So the compact profile declares what nearly every task needs and
 * keeps the rest behind `more_tools` (more_tools.ts), by window size: ToolDef.compactFrom.
 * The full profile has them all. Tools from outside (MCP servers, a host program,
 * extensions) are declared as long as they stay under a tenth of the window.
 *
 * ★ Chosen once per session. The list stands at the very front of the request: one tool more
 *   and the server reads the whole conversation again. That is also why the texts come out
 *   as plain strings here, rendered with the names this agent can really call (hint.ts).
 */
import { contextLimits } from "../agent/limits.ts"
import type { ModelInfo } from "../llm/types.ts"
import { withReach, type Reach } from "./hint.ts"
import { MORE_TOOLS, moreTools, serverOf } from "./more_tools.ts"
import { presentTool, render } from "./present.ts"
import { toolSchema, trimSchema } from "./schema.ts"
import type { ToolDef } from "./types.ts"

/** Agentflow is about these two */
const FOR_AGENTFLOW: ReadonlySet<string> = new Set(["task", "message"])
/** A subagent starts no others, and nobody reads its plan or answers it */
const NOT_FOR_SUBAGENTS: ReadonlySet<string> = new Set(["ask", "exit_plan", "task", "todo"])
/** Useless when nobody can answer */
const NEEDS_SOMEBODY: ReadonlySet<string> = new Set(["ask", "exit_plan"])

/** Part of the window the tools from outside may take before they go behind more_tools */
const EXTERNAL_SHARE = 0.1
/** Below this window that holds for the tools marked alwaysLoad too: a few of them took a third of a 32K one */
const ALWAYS_LOAD_FROM = 200_000

export interface ToolsetInput {
  /** alfa's own tools, already without what a rule forbids. Any order */
  builtin: readonly ToolDef<any>[]
  /** Those of MCP servers, a host program and extensions */
  external?: readonly ToolDef<any>[]
  info: Pick<ModelInfo, "limit" | "profile" | "promptProfile">
  role: "main" | "subagent"
  /** Nobody can answer a question in this run */
  unattended?: boolean
  /** On when the session starts */
  agentflow?: boolean
  /** False = the user has no SSH configuration */
  ssh?: boolean
  /** Names of the user's and the project's skills */
  ownSkills?: readonly string[]
  /** A task's `tools`: only these, and `message` */
  only?: readonly string[]
}

export interface Toolset {
  /** What goes into the request, sorted. Includes more_tools when something is deferred */
  declared: ToolDef<any>[]
  deferred: ToolDef<any>[]
  reach: Reach
  /** MCP servers whose tools are deferred, and those where that is so for a part of them */
  deferredServers: string[]
  partlyDeferredServers: string[]
}

export function selectTools(input: ToolsetInput): Toolset {
  const { info, only } = input
  const subagent = input.role === "subagent"
  const patches = info.promptProfile === "openai-codex"
  const wanted = (id: string): boolean => only === undefined || only.includes(id) || id === "message"

  const builtin = input.builtin.filter(({ id }) => {
    if (id === "apply_patch") return patches && wanted(id)
    if (patches && (id === "edit" || id === "write")) return false
    if (subagent && NOT_FOR_SUBAGENTS.has(id)) return false
    if (input.unattended && NEEDS_SOMEBODY.has(id)) return false
    if (id === "ssh" && input.ssh === false) return false
    return wanted(id)
  })
  const external = (input.external ?? []).filter(({ id }) => wanted(id))

  const direct = (tool: ToolDef<any>): boolean =>
    info.profile !== "compact" ||
    // Somebody chose exactly these
    only !== undefined ||
    tool.id === "apply_patch" ||
    info.limit.context >= (tool.compactFrom ?? Infinity) ||
    (subagent && tool.id === "message") ||
    (!subagent && input.agentflow === true && FOR_AGENTFLOW.has(tool.id))
  const behind = new Set(only ? [] : tooLarge(external, info.limit.context * EXTERNAL_SHARE, info.limit.context < ALWAYS_LOAD_FROM))

  const declared = sorted([...builtin.filter(direct), ...external.filter((tool) => !behind.has(tool))])
  const deferred = sorted([...builtin.filter((tool) => !direct(tool)), ...behind])
  const reach: Reach = {
    declared: new Set([...declared.map((tool) => tool.id), ...(deferred.length > 0 ? [MORE_TOOLS] : [])]),
    deferred: new Set(deferred.map((tool) => tool.id)),
  }
  const shown = { declared: declared.map((tool) => show(tool, input, reach)), deferred: deferred.map((tool) => show(tool, input, reach)) }
  if (deferred.length > 0) {
    const more = moreTools({ ...shown, builtin: new Set(builtin.map((tool) => tool.id)), profile: info.profile ?? "full", ownSkills: input.ownSkills ?? [] })
    shown.declared = sorted([...shown.declared, show(more, input, reach)])
  }
  const servers = [...new Set([...behind].flatMap((tool) => serverOf(tool.id) ?? []))].sort()
  const partly = servers.filter((server) => external.some((tool) => serverOf(tool.id) === server && !behind.has(tool)))
  return { ...shown, reach, deferredServers: servers.filter((server) => !partly.includes(server)), partlyDeferredServers: partly }
}

const sorted = (tools: readonly ToolDef<any>[]): ToolDef<any>[] => tools.toSorted((a, b) => a.id.localeCompare(b.id))

/** The tool as this agent sees it, and with this agent's names in the texts it returns */
function show(tool: ToolDef<any>, { info, role }: ToolsetInput, reach: Reach): ToolDef<any> {
  const compact = info.profile === "compact"
  const setup = { limits: contextLimits(info.limit) }
  const face = withReach(reach, () => presentTool(tool, { profile: compact ? "compact" : "full", subagent: role === "subagent", ...setup }))
  return {
    ...face,
    // What a server sent goes out as it is
    rawSchema: tool.rawSchema ?? trimSchema(face.rawSchema ?? toolSchema(tool.parameters), { bounds: !compact }),
    // The window of this agent's own model: a subagent may run on another one
    execute: (args, ctx) => withReach(reach, () => tool.execute(args, { ...ctx, ...setup })),
  }
}

/**
 * The tools to move out so the rest fits: whole servers, the largest first. A server with
 * half of its tools in the list would look as if it had no others. Only what is marked
 * alwaysLoad stays without its neighbours, and goes last, one by one.
 */
function tooLarge(tools: readonly ToolDef<any>[], budget: number, marked: boolean): ToolDef<any>[] {
  const large = (groups: ToolDef<any>[][]) => groups.toSorted((a, b) => size(b) - size(a))
  const [always, others] = [tools.filter((tool) => tool.alwaysLoad), tools.filter((tool) => !tool.alwaysLoad)]
  let total = size(tools)
  const out: ToolDef<any>[] = []
  for (const group of [...large([...Map.groupBy(others, (tool) => serverOf(tool.id) ?? "").values()]), ...(marked ? large(always.map((tool) => [tool])) : [])]) {
    if (total <= budget) break
    total -= size(group)
    out.push(...group)
  }
  return out
}

/** In tokens, with the ratio for dense text such as JSON */
function size(tools: readonly ToolDef<any>[]): number {
  let characters = 0
  for (const tool of tools) characters += tool.id.length + render(tool.description).length + JSON.stringify(tool.rawSchema ?? toolSchema(tool.parameters)).length
  return characters / 3.1
}
