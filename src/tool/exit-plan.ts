/**
 * exit_plan: show the user a plan and ask to begin.
 *
 * Declared in every mode, also where plan mode is off: the tool list is the start of every
 * request, and a tool that came and went with the mode would cost the prompt cache each time.
 * Called outside plan mode it says so and nothing happens.
 */
import { z } from "zod"
import type { ToolDef } from "./types.ts"

const Parameters = z.object({
  plan: z.string().describe(
    "The whole plan in markdown, for someone who has not followed your search: the goal in a sentence, the changes by file in the order you will make them, open choices with your proposal, and how you will check the result",
  ),
})

const CompactParameters = z.object({
  plan: z.string().describe("Markdown: the goal in one line, numbered steps with file paths, and how you will check the result"),
})

export const ExitPlanTool: ToolDef<z.infer<typeof Parameters>> = {
  id: "exit_plan",
  description:
    "Shows your plan to the user and asks to start. Call it in plan mode once you know what to change and how to check it. " +
    "If the user approves, alfa leaves plan mode and you do the work. If not, their comment comes back: change the plan and call this again.",
  parameters: Parameters,
  compact: { description: "Only in plan mode: shows the user your finished plan and asks to start.", parameters: CompactParameters },

  async execute(args, ctx) {
    const plan = args.plan?.trim()
    if (!plan) throw new Error("plan is empty. Write the whole plan into it: the user sees nothing else.")
    const decision = (await ctx.exitPlan?.(plan)) ?? { kind: "off" as const }
    const result = (output: string, title: string) => ({ output, title, metadata: { truncated: false, plan, decision: decision.kind } })
    switch (decision.kind) {
      case "off":
        return result("Plan mode is not on, so there is nothing to approve. Do the work the user asked for.", "plan mode is off")
      case "approved":
        return result(`The user approved the plan. Plan mode is off; permission mode is now ${decision.mode}. Carry out the plan, step by step.`, `approved · ${decision.mode}`)
      case "rejected":
        return result(`The user did not approve the plan${decision.comment ? ` and says: ${decision.comment}` : ""}. Plan mode is still on. Change the plan and call this again.`, "not approved")
    }
  },
}
