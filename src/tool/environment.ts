/**
 * When the model checks what this version can do, it reads facts from the host — it must
 * not guess config paths with ls, or pass off another agent's switches as ours.
 */
import { z } from "zod"
import type { ToolDef } from "./types.ts"
export const EnvironmentTool: ToolDef<Record<string, never>> = {
  id: "environment",
  description: "Shows what this alfa process may do right now: permission mode, sandbox, folders open to you, temporary directory, SSH access, config file paths, and the commands with which the user changes them. Call it before you answer a question about any of these or blame one of them for a failure: they can change during the session, and other agents work differently. It does not test the network.",
  compact: { description: "Shows the permission mode, sandbox, open folders, temporary directory and config paths of this run. Call it before you answer a question about them." },
  parameters: z.object({}),
  async execute(_args, ctx) {
    await ctx.ask({ permission: "environment", patterns: ["*"] })
    const state = ctx.runtime?.()
    return { output: state ? JSON.stringify(state, null, 2) : "This run does not report its settings. Say that you cannot see them; do not guess.", metadata: { truncated: false, available: !!state } }
  },
}
