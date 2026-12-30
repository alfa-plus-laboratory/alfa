/**
 * task tool: dispatch a subagent and **come straight back**; you'll be told when it's done.
 *
 * ── Three versions back and forth, worth writing down ──
 * v1: return as soon as it starts, collect the result with `job output`. In real runs the
 *   model, having sent someone out and with nothing left on its hands, went on to do the
 *   same job all over again itself — because nobody had told it "just wait".
 * v2: stand and wait instead. That stopped the duplicate work, but a whole turn was tied
 *   up, and the user could not get a word in until the subagent finished — when the point
 *   of "sending someone out" already includes "I can do other things meanwhile", and the
 *   same goes for the user.
 * v3 (this one): **return as soon as it starts, but the result is pushed to it, not fetched
 *   by it**. The moment the subagent finishes talking, its report enters the main session
 *   as a synthetic message and the main agent is woken up to carry on. So all three
 *   parties end up where they belong: the subagent works quietly in the background, the
 *   main agent waits when it should wait and talks to the user when it should talk, and
 *   the prompt in the user's hands stays theirs the whole time.
 *
 * ── So this tool **does not wait**, and the model should not poll either ──
 * That is why the description hard-codes two things: the result comes back on its own (do
 * not go fishing for it in `job output`), and if there is nothing else to do after
 * dispatching, say one short line and stop — stopping is not slacking off, it is handing
 * the conversation back to the user.
 *
 * ── What the description says, and what it leaves to the parameters ──
 * The test: **what the parameter descriptions already say, don't say a second time; what
 * only takes effect after the call, must stay.** The semantics of `after` / `model` /
 * `effort` / `tools` live in the parameter descriptions (always loaded); the description
 * carries only what they can't: what happens after the call, how to split writers, where a
 * chained answer goes, how to follow up.
 *
 * ★ Tried and reverted: moving "how to use it well" (chaining, follow-ups, setup, writers)
 *   into an `alfa-subagents` built-in skill, with a closing line here saying "open it
 *   first". That line covered nearly every real dispatch, so the model opened the skill
 *   before each one — an extra step and a "let me check the skill first" line every time
 *   — and most of what it held was behavior shaping (don't duplicate, split by file, don't
 *   downgrade the model unasked), which the ★ in prompt/builtin-skills.ts says a skill
 *   can't carry. Folded back, condensed: about 1k characters in the cached prefix, and
 *   subagents don't pay it (task isn't in their tool list).
 *
 * ── Following up is `message`, not a parameter here ──
 * A finished subagent's session lies intact in the store, with no expiry; a message to it
 * wakes it holding everything it read (tool/message.ts). This tool had a `resume`
 * parameter for that; once message could reach a working subagent too, two ways to say
 * "talk to that one" only made the model choose between them, so task now only starts.
 * ⚠ The description presents following up as the normal thing to do and says nothing
 *   about history being re-sent. The old skill stressed that in bold, and the model took
 *   it as a risk to warn the user about every time they asked to continue with a subagent
 *   — when re-sending history is what every turn of every conversation does, mostly at
 *   the cached rate. The only real line is "same work → message it, unrelated work →
 *   fresh", stated without a cost argument.
 *
 * ── model / effort / tools: the setup is the caller's, the checking is not ──
 * All three default to "same as me" and are fixed for the subagent's life. Names are
 * checked in agent/subagent.ts (resolveSetup), which knows the tool list and the model
 * registry.
 */
import { z } from "zod"
import { REASONING_EFFORTS } from "../llm/types.ts"
import type { ToolDef } from "./types.ts"

const Parameters = z.object({
  name: z.string().describe("What kind of agent it is, in one to three words: research agent, test agent. It becomes the job name."),
  after: z.array(z.string()).optional()
    .describe("Names of subagents that must finish first. Their reports are put at the top of this brief. One that another subagent waits for delivers its answer to that one, not to you."),
  model: z.string().optional().describe("provider/model. Leave out to use yours; set it only if the user asked or the job is clearly mechanical."),
  effort: z.enum(REASONING_EFFORTS).optional().describe("How hard it thinks. Leave out to use yours."),
  tools: z.array(z.string()).optional()
    .describe('The only tools it gets, for example ["read", "grep", "glob"] for a job that must not change anything. Leave out to give it all it can have.'),
  prompt: z.string().describe("The whole brief. Its first line is shown to the user, so let that line say what the job is."),
})

type Args = z.infer<typeof Parameters>

const DESCRIPTION = `Gives one job to a subagent, which works on it in the background with its own context window. The call returns at once.

Use it when a job means reading a lot for a short answer, when parts can be done at the same time, or when someone who did not do the work should check it. Work of two or three calls is faster to do yourself.

The brief:
- The subagent sees nothing of this conversation. Write down the goal, where to start, which files are its own, what "done" means, and what to report and how much ("every call site as file:line").
- If a skill covers the job, name it in the brief; do not paste its text.
- It cannot ask the user, so settle the user's decisions first. It can ask you with \`message\`.
- It can edit files, and nothing merges the work of two subagents. Split writers by file or folder.

After the call:
- Its report is delivered to you as a message when it is done. Do not check on it and do not do the same work yourself.
- Start the other independent parts in the same step. Then do what does not need the reports, or say in one line what is running and end your turn; you are woken when a report arrives.
- To continue with a finished subagent, send it a \`message\`: it still knows everything it did. Start a new one for unrelated work.`

export const TaskTool: ToolDef<Args> = {
  id: "task",
  description: DESCRIPTION,
  parameters: Parameters,
  compact: {
    description: `Gives one job to a subagent that works in the background with its own context. Use it for a job that needs much reading for a short answer, for a part that does not depend on the rest, or to have finished work checked.
Its report arrives later as a message: do not do that job yourself and do not check on it. If nothing else is left to do, say in one line what is running and end your turn. To continue with a finished subagent, use message.`,
    parameters: z.object({
      name: z.string().describe("Kind of agent in one to three words, such as research agent"),
      after: z.array(z.string()).optional().describe("Names of subagents that must finish first; their reports go into this job, not to you"),
      model: z.string().optional().describe("provider/model, only if the user asked for one"),
      tools: z.array(z.string()).optional().describe('Only these tools, for example ["read","grep","glob"] for a job that must change nothing'),
      prompt: z.string().describe("The whole job. The subagent sees nothing of this conversation: give the goal, where to start, which files it may change, and what to report. The user sees the first line."),
    }),
  },
  catalog: "task(name, prompt): give a job to a subagent",
  compactFrom: 128_000,

  async execute(args, ctx) {
    if (!ctx.agents) {
      throw new Error(
        "Subagents are not available in this run. Do the work yourself, in this conversation.",
      )
    }

    const name = args.name.trim()
    const after = (args.after ?? []).map((id) => id.trim()).filter((id) => id.length > 0)

    // One pass through the permission gate. The subagent still goes through the gate on
    // every step of its own (it uses the same rule table); what is asked here is a
    // different question: **whether to let it go at all**. Someone who doesn't want the
    // agent dispatching work on its own needs a place to say no, and that place can only
    // be here
    // The setup goes on the card too: "a subagent that can only read" and "one that can run
    // anything" are different things to approve, and the brief alone doesn't say which
    const setup = [
      args.model?.trim() ? `model: ${args.model.trim()}` : "",
      args.effort ? `effort: ${args.effort}` : "",
      args.tools ? `tools: ${args.tools.join(", ")}` : "",
    ].filter((line) => line.length > 0)
    await ctx.ask({
      permission: "task",
      patterns: ["*"],
      metadata: { preview: `${name}${setup.length > 0 ? `\n${setup.join(" · ")}` : ""}\n\n${args.prompt}` },
    })

    const job = await ctx.agents.start({
      name,
      prompt: args.prompt,
      ...(after.length > 0 ? { after } : {}),
      ...(args.model?.trim() ? { model: args.model.trim() } : {}),
      ...(args.effort ? { effort: args.effort } : {}),
      ...(args.tools ? { tools: args.tools } : {}),
    })
    ctx.metadata({ job: job.id, session: job.sessionID, description: job.command })

    // The queued ones, too, must **say right away what they are waiting for**. Reply with
    // just "it has been dispatched" and a little later the model notices in `job list` that
    // it hasn't moved at all, then goes fishing in `job output` — when it hasn't done
    // anything yet
    if (job.status === "queued") {
      const when = after.length > 0 ? `when ${after.join(", ")} ${after.length === 1 ? "has" : "have"} finished, with ${after.length === 1 ? "its report" : "their reports"} in its brief` : "when a slot is free"
      return {
        output: `Subagent "${job.id}" is queued: ${job.command}\nIt starts on its own ${when}.`,
        title: `${job.id} queued`,
        metadata: { truncated: false, job: job.id, started: true, queued: true },
      }
    }

    // Two ways it can already be over within the few hundred ms after starting, and they
    // **must be told apart**:
    //   exit 0   — the job was tiny, it has already answered. Report it as a "failure"
    //              and the model will dispatch it all over again
    //   non-zero — wrong credentials, a mistyped model name and the like: report it as the
    //              failure it is, not as "it has been dispatched"
    // Both must **hand over the report right here**, and claim it with claimReport —
    // otherwise the push at completion delivers the same conclusion a second time (see
    // AgentJobs.claimReport)
    if (job.status === "exited") {
      const report = ctx.agents.claimReport(job.id) ?? "It said nothing."
      const failed = job.exit !== 0
      return {
        output: failed
          ? `Subagent "${job.id}" stopped without doing the work:\n\n${report}`
          : `Subagent "${job.id}" has already finished. Its report:\n\n${report}`,
        title: failed ? `${job.id} failed to start` : `${job.id} · done`,
        metadata: { truncated: false, job: job.id, started: !failed, answered: !failed },
      }
    }

    return {
      output:
        `Subagent "${job.id}" is working on: ${job.command}\n` +
        `Its report arrives as a message; do not poll for it. Start the other subagents you need now, or do something ` +
        `else that is useful. If nothing is left, say in one line what is running and end your turn.`,
      title: `${job.id} started`,
      metadata: { truncated: false, job: job.id, started: true },
    }
  },
}
