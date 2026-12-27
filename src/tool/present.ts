/**
 * Which texts of a tool a model gets: the full ones, the compact ones, or the ones for a
 * subagent.
 *
 * ★ Only the texts are swapped. The compact schema leaves out what a small model rarely
 *   needs, so it goes out as rawSchema while `parameters` stays the full one: a model that
 *   sends a left-out argument anyway has it obeyed, not dropped. A bash call whose workdir
 *   vanished without a word would run in the wrong folder.
 */
import { z, type ZodType } from "zod"
import { contextLimits, type ContextLimits } from "../agent/limits.ts"
import type { ToolContext, ToolDef, ToolSetup, ToolText, ToolTexts } from "./types.ts"

/** A large window, and every tool in the list: what holds where nobody says otherwise */
const DEFAULT_SETUP: ToolSetup = { limits: contextLimits({ context: 200_000, output: 32_000 }), declares: () => true }

export function limitsOf(ctx: Pick<ToolContext, "limits">): ContextLimits {
  return ctx.limits ?? DEFAULT_SETUP.limits
}

export interface Presentation extends Partial<ToolSetup> {
  profile?: "full" | "compact"
  subagent?: boolean
}

export function presentTool<Args>(def: ToolDef<Args>, options: Presentation = {}): ToolDef<Args> {
  const setup: ToolSetup = { limits: options.limits ?? DEFAULT_SETUP.limits, declares: options.declares ?? DEFAULT_SETUP.declares }
  const role: ToolTexts & { compact?: ToolTexts } = (options.subagent ? def.subagent : undefined) ?? def
  const texts = (options.profile === "compact" ? role.compact : undefined) ?? role
  const shown = typeof texts.parameters === "function" ? texts.parameters(setup) : texts.parameters
  return {
    ...def,
    description: render(texts.description, setup),
    ...(shown && shown !== def.parameters ? { rawSchema: schemaOf(shown) } : {}),
  }
}

export function render(text: ToolText, setup: ToolSetup = DEFAULT_SETUP): string {
  return typeof text === "function" ? text(setup) : text
}

/** What a model may send, so defaults and transforms don't show */
function schemaOf(parameters: ZodType): unknown {
  return z.toJSONSchema(parameters, { io: "input" })
}
