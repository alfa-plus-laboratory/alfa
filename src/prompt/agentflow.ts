/**
 * What the model is told while agentflow is on.
 *
 * Four stronger versions were withdrawn. Tools taken from the main agent, or a quota of
 * calls: it told the user "I can't". A bare criterion for when to delegate: it lost to
 * "doing it myself is faster" and nothing changed. "You are the foreman, not a worker": it
 * sent out two subagents for a one-line change.
 *
 * What stays is what the switch really buys, several at once, plus a concrete number and an
 * explicit way to do the work yourself. That a job is now and then done alone which could
 * have been split is the cheaper mistake.
 */
import { MAX_FLOW_ALIVE_JOBS } from "../agent/flow.ts"
import type { ModelProfile } from "../llm/types.ts"
import { callHint } from "../tool/hint.ts"
import { note } from "./note.ts"

export interface FlowBlock {
  /** How many run at the same time */
  window: number
  /** How many may be queued or running. See flowTotal */
  total: number
  profile: ModelProfile
  /** The server answers one request at a time, so subagents save room and not time */
  serial?: boolean
}

/**
 * Every report lands in the main agent's window with about 400 tokens, and a small one is
 * full long before a hundred of them are in. A quarter of it may go to reports.
 */
export function flowTotal(profile: ModelProfile, compactAt: number): number {
  if (profile === "full") return MAX_FLOW_ALIVE_JOBS
  return Math.min(MAX_FLOW_ALIVE_JOBS, Math.max(2, Math.floor(compactAt / 4 / 400)))
}

export function agentflowBlock({ window, total, profile, serial }: FlowBlock): string {
  if (serial) return SERIAL
  return profile === "compact" ? compact(window, total) : full(window, total)
}

/**
 * Sent when the switch is flipped during a session. The system prompt stays as it was, so
 * the block travels in the note; in a long session a message at that moment also counts for
 * more than a change in a text the model has seen since the first request.
 */
export const agentflowNote = (flow: FlowBlock | false, usual: number): string => note(agentflowChange(flow, usual))

export function agentflowChange(flow: FlowBlock | false, usual: number): string {
  if (flow === false) {
    return `The user switched agentflow off. Work as usual from here: at most ${usual} ${usual === 1 ? "subagent" : "subagents"} at a time, and only where one clearly helps. Nothing that is finished needs redoing.`
  }
  const task = callHint("task")
  const start = task === "`task`" ? "" : ` Start subagents with ${task}.`
  return `The user switched agentflow on. It holds from here; nothing that is finished needs redoing.${start}\n\n${agentflowBlock(flow)}`
}

/** The last switch a conversation has told of, for a session taken up again. undefined = none */
export function toldFlow(texts: readonly string[]): boolean | undefined {
  const last = texts.findLast((text) => text.includes("The user switched agentflow "))
  return last === undefined ? undefined : last.includes("The user switched agentflow on.")
}

const full = (window: number, total: number): string => `# Agentflow is on

The user wants independent parts of the work done at the same time. You can have **${total} subagents in flight**, ${window} of them running at any moment; the rest start on their own as slots free up. Nothing else changes: every tool is still yours, and doing something yourself is often right.

When a job arrives, ask first: can it be cut into parts that do not need each other's results? If it can, write all the briefs and send them all out **in one turn**. Three subagents started together take as long as one. Sending one, waiting for it and then sending the next is thinking in a single thread, which is the habit this switch is there to break.

Send out:
- Independent parts of a real size, one subagent for each: modules to survey, call sites to fix, separate questions.
- Work that reads a lot to answer a little. The reading stays in its context, and you get the answer.
- A check of substantial work by a subagent that did not do it. Give it the requirement and the diff, and ask it to prove the work wrong or to say that it could not.
- Two or three different approaches, when the choice is open and expensive to get wrong.

Do it yourself when the brief would be longer than the change: an edit you already know, one command, one file. Do it yourself too when it depends on this conversation, because a subagent knows only its brief. There is no quota either way, and the user pays for every subagent.

A large job usually goes: survey in parallel; choose the approach yourself; settle with the user what changes the result, before the briefs go out; split the writing by file or folder, so that no two subagents write in the same place; have the result checked by one that was not involved; report in your own words, including what failed and what is open.`

const compact = (window: number, total: number): string => `# Agentflow is on
The user wants independent work done in parallel. You can have ${total} subagents in flight; ${window} run at a time and the rest start by themselves when one finishes. You still have every tool and can do any part yourself.
- Before a larger job, ask: which parts do not need each other? Start one subagent per part, all in one reply.
- Good parts are separate folders or questions to look into, separate files to change, and a check of finished work by an agent that did not do it.
- Do a part yourself when the brief would be longer than the change, or when it depends on this conversation.
- Settle questions for the user first. A subagent cannot ask them.
- Give each writer its own files. Two writers in one file overwrite each other.
- Ask a checker to prove the work wrong, and to say so if it cannot.
- Tell the user about failed or empty results as plainly as about good ones.`

const SERIAL = `# Agentflow is on
The user wants you to use subagents. This server handles one request at a time, so they run one after another: they save space in this conversation, not time. You still have every tool and can do any part yourself.
- Use a subagent for a part that needs a lot of reading for a short answer, and to have finished work checked by an agent that did not do it. Ask that one to prove the work wrong, and to say so if it cannot.
- Do a part yourself when the brief would be longer than the change, or when it depends on this conversation.
- Settle questions for the user first. A subagent cannot ask them.`
