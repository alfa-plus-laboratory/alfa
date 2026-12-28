/**
 * job tool: watch / wait on / stop what runs in the background — processes, and subagents.
 *
 * ── Why one tool with three actions, not three tools ──
 * They answer three stages of the same question: "what is running now" → "what did it
 * say" → "stop it". Split into three tools, the tool list grows by half, and the tool list
 * is something **sent again on every turn** — see the usage report in agent/context.ts.
 *
 * ── Why processes and subagents belong to the same tool ──
 * See the top of tool/background.ts. The gist: for the model, the questions to ask about
 * these two are exactly the same, and two separate sets would only force it to first
 * think "which kind is this id" every time — a question worth nothing to it. The process
 * table is a module singleton (started by bash); the subagent table is **injected** (it
 * has to start a whole loop, and src/tool doesn't know about the loop). Both sides have
 * the same shape, so there is basically no branching below.
 *
 * ── Only the new part ──
 * output takes what came "since last time" (the cursor lives on each side's own table).
 * Otherwise, a server that has been running for ten minutes could blow up the window on
 * the second ask, and 99% of it would be stuff it has already read.
 *
 * ── wait is half the reason this tool exists ──
 * If "start a server and then hit it" could only be done by polling, the model would
 * write `sleep 3 && curl` — a guessed number of seconds: too short and it fails, too long
 * and it waits for nothing. wait turns it into one definite call: wait until there is
 * output, or the process exits, or it times out, and whichever comes first is clearly
 * reported. It is for processes only: on a subagent wait is forced to 0, because its
 * result is pushed into the main conversation the moment it is done (see the ★ on waitMs
 * in execute).
 */
import { z } from "zod"
import type { AgentJobs, JobReadResult, JobSnapshot } from "./background.ts"
import { kill, list, ownedBy, read, UnknownJobError } from "./bash/jobs.ts"
import { cleanOutput, cutNote, lastPart } from "./bash/output.ts"
import { saveOutput } from "./fit.ts"
import { limitsOf } from "./present.ts"
import type { ToolDef, ToolContext } from "./types.ts"

/**
 * Upper limit for wait. Any longer and it should go do something else — an agent
 * shouldn't spend a whole turn waiting
 */
const MAX_WAIT_SECONDS = 120

const Parameters = z.object({
  action: z.enum(["list", "output", "kill"]),
  id: z.string().optional().describe("The job's name from the list. Needed for output and kill."),
  wait: z.number().min(0).max(MAX_WAIT_SECONDS).optional()
    .describe(`Only for the output of a command: wait up to this many seconds for something new, at most ${MAX_WAIT_SECONDS}`),
})

type Args = z.infer<typeof Parameters>

const DESCRIPTION = `Lists, reads or stops background work: commands started with \`background: true\`, and subagents.

- list: everything started in this session and what each is doing.
- output: what a job printed since you last read it, and whether it still runs. After starting a server, pass \`wait\` to get its first output instead of using sleep.
- kill: stops it. The result says whether the process is really gone; report it as stopped only then. A stopped subagent keeps its conversation, and a \`message\` wakes it.

A subagent's report reaches you on its own, and so does the end of a command, so look at one only when the user asks how it is going. Stop a server you no longer need; it holds its port until the session ends.`

export const JobTool: ToolDef<Args> = {
  id: "job",
  outputSource: "command",
  keep: "end",
  description: DESCRIPTION,
  parameters: Parameters,
  compact: {
    description: "Lists, reads or stops background commands and subagents. Stop a server you no longer need. A subagent's report and the end of a command arrive on their own; read one only when the user asks how it is going.",
    parameters: z.object({
      action: z.enum(["list", "output", "kill"]).describe("output returns only what is new since your last read"),
      id: z.string().optional().describe("The job's name, from list"),
      wait: z.number().optional().describe(`With output, for a command: seconds to wait for something new, at most ${MAX_WAIT_SECONDS}`),
    }),
  },
  catalog: "job(action, id): read or stop a background command",
  compactFrom: 128_000,

  async execute(args, ctx) {
    // Permission: watching and stopping what it started itself doesn't ask again. The two
    // real gates are elsewhere — commands were authorized over in bash, dispatching work
    // was authorized over in task; nothing here touches anything new
    if (args.action === "list") {
      // A subagent only sees the processes it started (see list in bash/jobs.ts): with a
      // shared table and a shared cursor, one casual read by it would take away output the
      // main agent hasn't read yet
      const jobs = [...list(ctx.owner), ...(ctx.agents?.list() ?? [])].toSorted(
        (a, b) => a.startedAt - b.startedAt,
      )
      const running = jobs.filter((job) => job.status === "running").length
      const queued = jobs.filter((job) => job.status === "queued").length
      return {
        output: jobs.length === 0 ? "Nothing running in the background." : jobs.map(describe).join("\n"),
        title: `${running} running${queued > 0 ? ` · ${queued} queued` : ""}`,
        metadata: { truncated: false, jobs: jobs.length },
      }
    }

    const id = args.id?.trim()
    if (!id) throw new Error(`id is missing: action ${args.action} needs the name of the job. Action list shows the names.`)
    const agents = agentOwning(ctx, id)
    // A process it didn't start simply doesn't exist as far as it's concerned — report "no
    // such job" rather than "not allowed to touch it"; the latter only sets it looking for a
    // way around
    if (!agents && !ownedBy(id, ctx.owner)) throw new UnknownJobError(id, [...list(ctx.owner), ...(ctx.agents?.list() ?? [])].map((job) => job.id))

    // ── kill on a subagent stops its work, nothing more ──
    // There used to be suspend (stop, keep) and kill (stop, remove for good), the second
    // made so finished subagents could be cleared out of the pinned row and the list. The
    // pinned row now shows only working ones, and a message wakes a finished one, so
    // removal no longer earns a word in the model's vocabulary (see the header of
    // agent/subagent.ts).
    if (args.action === "kill") {
      const agentResult = agents ? await agents.suspend(id) : undefined
      const result = agentResult ?? await kill(id)
      // ★ "Stopped" must not be reported unconditionally.
      //
      // This sentence used to be hard-coded, when all it actually said was "our bookkeeping
      // has been marked done" — what real runs ran into was `job kill` replying Stopped dev
      // while that dev server still held its port. An untrustworthy success message is far
      // worse than a failure message: the model carries on with it (starts something on
      // the same port, reports "all cleaned up"), and every step rests on something that
      // never happened.
      const stopped = result.job.status === "exited"
      ctx.metadata({ job: id, killed: stopped })
      const why = result.detail
      const gone = agentResult ? " It keeps its conversation; a message to it wakes it again." : ""
      const head = stopped
        ? why
          ? `Stopped ${id} — but: ${why}. Check for yourself before you rely on it (is the port free? is the process gone?).${gone}`
          : `Stopped ${id}.${gone}`
        : `Could NOT stop ${id}${why ? ` — ${why}` : ""}. It is still running. Do not report it as stopped: ` +
          `find it yourself (by port or by name) and say plainly what you did.${gone}`
      return {
        output: [head, outputBlock(result, ctx) || "(no output)"].join("\n\n"),
        title: stopped ? `${id} stopped` : `${id} still running`,
        metadata: { truncated: false, job: id, killed: stopped, exit: result.job.exit ?? null },
      }
    }

    // ★ wait on a subagent is **always treated as 0**.
    //
    // ── Why "can't", rather than "discouraged" ──
    // The description says "its answer is delivered on its own, don't wait" in three
    // places, and in real runs the model still goes `wait: 120` the moment the user asks
    // "what is that subagent doing". The cost isn't one extra step: for those two minutes
    // the main agent is **dead** — anything the user interjects isn't seen until this
    // step's tool call returns, and the very question they just asked shows they want to
    // talk.
    //
    // And for a subagent, wait never had a legitimate use: the moment it has a result, a
    // message is pushed to the main agent (see v3 in tool/task.ts), so standing there
    // waiting is pure duplication. wait is kept for processes — "start a server, then wait
    // for it to say listening" can only be done this way.
    const waitMs = agents ? 0 : Math.round(Math.min(args.wait ?? 0, MAX_WAIT_SECONDS) * 1000)
    const ignoredWait = agents !== undefined && (args.wait ?? 0) > 0
    const result: JobReadResult = agents ? await agents.read(id, waitMs) : await read(id, waitMs)
    ctx.metadata({ job: id })
    const head = describe(result.job)
    const body = outputBlock(result, ctx)
      || (result.job.status === "queued" ? "(it has not started yet)" : result.job.status === "running" ? "(nothing new; still running)" : "(no further output)")
    // If it asked for a wait it must know that the wait **did not happen**: left unsaid, it
    // would think it had already waited, so "nothing came of the wait" turns into "it's
    // stuck", and then it waits again
    const note = ignoredWait && result.job.status !== "exited"
      ? "\n\n(wait works only for commands. The subagent's report comes to you as a message; if nothing else is left to do, end your turn.)"
      : ""
    return {
      output: [head, body].join("\n\n") + note,
      title: `${id} · ${result.output.length > 0 ? "new output" : result.job.status}`,
      metadata: {
        truncated: false,
        job: id,
        alive: result.job.status !== "exited",
        exit: result.job.exit ?? null,
      },
    }
  },
}

/**
 * Is this id a subagent.
 *
 * Names are unique across both kinds of job (see reserveName in tool/background.ts), so
 * one question is enough; it can never hit on both sides. When neither side knows it,
 * **fall back to the process path** — let that throw UnknownJobError, whose message says
 * "use list to see what there is".
 */
function agentOwning(ctx: ToolContext, id: string): AgentJobs | undefined {
  return ctx.agents?.has(id) ? ctx.agents : undefined
}

/**
 * A one-line status, for the model. The user's `/jobs` and `/agents` lines are built
 * separately, in cli/slash.ts
 */
function describe(job: JobSnapshot): string {
  const ran = elapsed((job.endedAt ?? Date.now()) - job.startedAt)
  // Say who started it, too: when a process you never started suddenly shows up in the
  // list and it doesn't say which subagent started it, the model can only guess — and it
  // will most likely guess "I started it and forgot"
  const by = job.owner ? ` (started by subagent ${job.owner})` : ""
  // The setup a task chose, so a read-only scout and an editor aren't told apart only by
  // memory of the call that started them
  const setup = job.setup
    ? ` [${[
        job.setup.model ? `model ${job.setup.model}` : "",
        job.setup.effort ? `effort ${job.setup.effort}` : "",
        job.setup.tools ? `tools ${job.setup.tools.join(",")}` : "",
      ].filter((part) => part.length > 0).join("; ")}]`
    : ""
  const what = (job.kind === "agent" ? `subagent: ${job.command}` : job.command) + by + setup
  if (job.status === "queued") {
    // Spell out who it is waiting for. Say just "queued" and the model's next step is to
    // ask "why isn't it running" — when the answer (it is waiting for scout and scout-2)
    // was right at hand
    const behind = job.after && job.after.length > 0 ? `waiting for ${job.after.join(", ")}` : "waiting for a free slot"
    return `${job.id}  queued (${behind})  ${what}`
  }
  if (job.status === "running") {
    const pending = job.pending > 0 ? `, ${job.pending} chars unread` : ""
    const doing = job.activity ? `, now: ${job.activity}` : ""
    return `${job.id}  running ${ran}${pending}${doing}  ${what}`
  }
  const how = job.signal ? `stopped by ${job.signal}` : job.exit === undefined ? "exit code unknown" : `exit ${job.exit ?? "?"}`
  // A finished subagent is not gone: say so where the model looks, or "finished" reads as
  // "used up" and it dispatches a blank one to redo the background it already has
  if (job.kind === "agent") return `${job.id}  finished after ${ran} (${how}, ${job.steps ?? 0} steps; a message to "${job.id}" wakes it with its memory)  ${what}`
  return `${job.id}  finished after ${ran} (${how})  ${what}`
}

/**
 * Duration. **Deliberately not reusing the one in cli/render.ts**: src/tool shouldn't
 * depend back on the rendering layer, and the two want different things anyway — that one
 * is for a six-column terminal cell, this one is prose for the model to read, where
 * `2m14s` is easier to understand than `134.0s`.
 */
function elapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  const minutes = Math.floor(ms / 60_000)
  return `${minutes}m${Math.round((ms % 60_000) / 1000)}s`
}

/** The new output, cut like that of a command in the foreground. "" = nothing to show */
function outputBlock(result: JobReadResult, ctx: ToolContext): string {
  const text = cleanOutput(result.output).trim(), { lines, bytes } = limitsOf(ctx).bash
  const shown = lastPart(text, lines, bytes)
  if (!shown.cut) return text
  const file = result.job.outputPath ?? saveOutput(`job_${result.job.id}`, text)
  return `${cutNote(shown.text, text.split("\n").length, file)}\n${shown.text}`
}
