/**
 * Assembling the system prompt: templates and blocks, in the order that serves the cache.
 *
 * The default/Anthropic templates began as adaptations from opencode (MIT); their notices are
 * in NOTICE (a .txt template can't carry a header of its own, it goes to the model verbatim).
 *
 * ── Two parts ──
 *   [0] template, safety, untrusted   the same in every session of every project
 *   [1] everything of this session    built once when it starts, never again
 * They become the two system messages with a cache breakpoint each. The order can't be
 * reversed: a cache hits by prefix, so what changes most stands last. What changes *during*
 * a session isn't in here at all; it is announced in the conversation (session-note.ts).
 *
 * ── Profiles ──
 * "full" has three templates, because the models differ in how they finish, check and
 * report; what is the same for all of them is in safety.ts and untrusted.ts. "compact" is
 * for what a small machine runs: templates/local.txt says it all, and safety and untrusted
 * are left out, being summed up there.
 */
import ANTHROPIC_TEMPLATE from "./templates/anthropic.txt" with { type: "text" }
import DEFAULT_TEMPLATE from "./templates/default.txt" with { type: "text" }
import LOCAL_TEMPLATE from "./templates/local.txt" with { type: "text" }
import CODEX_TEMPLATE from "./templates/openai-codex.txt" with { type: "text" }
import { replyInstruction, type LanguageChoice } from "../i18n/index.ts"
import type { ModelInfo, ModelProfile } from "../llm/types.ts"
import { agentflowBlock, type FlowBlock } from "./agentflow.ts"
import { environmentBlock, type EnvInput } from "./env.ts"
import { discoverInstructions, renderInstructions, type InstructionFile } from "./instructions.ts"
import { mcpBlock } from "./mcp.ts"
import { safetyBlock } from "./safety.ts"
import { skillCatalogue, type SkillSet } from "./skills.ts"
import { subagentBlock } from "./subagent.ts"
import { untrustedBlock } from "./untrusted.ts"

export type TemplateName = "anthropic" | "default" | "openai-codex"

/**
 * By the model's name, wherever it is served: a gateway lists `vendor/claude-…`, and there
 * the Claude template fits as well as at the vendor. The Codex text comes only by an
 * explicit setting, because it belongs together with apply_patch.
 */
export function templateFor(info: Pick<ModelInfo, "ref" | "promptTemplate" | "promptProfile">): TemplateName {
  if (info.promptProfile === "openai-codex") return "openai-codex"
  if (info.promptTemplate === "anthropic" || /(^|[/.])claude-/i.test(info.ref.modelID)) return "anthropic"
  return "default"
}

const TEMPLATES: Record<TemplateName, string> = {
  anthropic: ANTHROPIC_TEMPLATE.trim(),
  default: DEFAULT_TEMPLATE.trim(),
  "openai-codex": CODEX_TEMPLATE.trim(),
}

/** ★ The last section of all three templates. A subagent talks to nobody, so it is cut here */
const FOR_THE_USER = "\n# Talking to the user\n"

export interface SystemInput extends EnvInput {
  /** Only matters in the full profile */
  template: TemplateName
  profile?: ModelProfile
  role?: "main" | "subagent"
  home?: string
  configDirectory?: string
  /** If already discovered, pass them in to avoid reading the disk again */
  instructions?: InstructionFile[]
  /** Per file. See ContextLimits.instructionBytes */
  instructionBytes?: number
  /** See DiscoverInput */
  closedBy?(path: string): string | undefined
  /** Language the model should answer in. Defaults to auto (follow the user's language) */
  replyLanguage?: LanguageChoice
  /** Only when agentflow is on as the session starts. Never for a subagent: it has no `task` */
  agentflow?: Omit<FlowBlock, "profile">
  /** The catalogue, one line per skill. Not given = there is none, or no `skill` tool is declared */
  skills?: SkillSet
  /** Names of the MCP servers connected at the start */
  mcpServers?: readonly string[]
  /** Those of them whose tools are only reachable through more_tools */
  mcpDeferred?: readonly string[]
  /** And those of which that is so for some tools */
  mcpPartlyDeferred?: readonly string[]
  /** What a host program or a flag adds. Near the end, so it counts for more than the rest */
  append?: string
  /**
   * Whether this folder's instruction files may go into the prompt. Defaults to true.
   *
   * ★ When false, not a word of the project's own is sent; the global file still is, the
   *   user wrote that one. Filtered here and not in discoverInstructions, because
   *   `/instructions` has to list the ones held back too.
   */
  trustProject?: boolean
}

export interface SystemPrompt {
  /** Fed directly into LLMRequest.system */
  parts: string[]
  /** Instruction files actually in effect */
  instructions: InstructionFile[]
}

export function buildSystem(input: SystemInput): SystemPrompt {
  const found =
    input.instructions ??
    discoverInstructions({
      cwd: input.cwd,
      root: input.root,
      ...(input.home ? { home: input.home } : {}),
      ...(input.configDirectory ? { configDirectory: input.configDirectory } : {}),
      ...(input.instructionBytes ? { maxFileBytes: input.instructionBytes } : {}),
      ...(input.closedBy ? { closedBy: input.closedBy } : {}),
    })
  const instructions = input.trustProject === false ? found.filter((file) => file.scope === "global") : found
  const profile = input.profile ?? "full"
  const subagent = input.role === "subagent"

  const fixed = profile === "compact"
    ? [LOCAL_TEMPLATE.trim()]
    : [subagent ? forSubagent(TEMPLATES[input.template]) : TEMPLATES[input.template], safetyBlock(), untrustedBlock()]
  const session = [
    !subagent && input.agentflow ? agentflowBlock({ ...input.agentflow, profile }) : "",
    subagent ? "" : mcpBlock(input.mcpServers ?? [], input.mcpDeferred, input.mcpPartlyDeferred),
    input.skills ? skillCatalogue(input.skills) : "",
    renderInstructions(instructions),
    environmentBlock(input, profile),
    subagent ? "" : input.append?.trim() ?? "",
    // Late, so it is really followed: "told to use Japanese, still answers in English" is
    // something the user sees at once
    replyInstruction(input.replyLanguage ?? "auto"),
    subagent ? subagentBlock(profile) : "",
  ]
  const join = (blocks: string[]): string => blocks.filter((block) => block.length > 0).join("\n\n")
  return { parts: [join(fixed), join(session)], instructions }
}

function forSubagent(template: string): string {
  const at = template.indexOf(FOR_THE_USER)
  return at < 0 ? template : template.slice(0, at).trimEnd()
}
