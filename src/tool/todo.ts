/**
 * todo tool: the plan for the current stretch of work.
 *
 * ── It is first and foremost for **the user** to see ──
 * An agent that has been running for two minutes and called a dozen-odd tools leaves
 * nothing on screen but a string of `✓ read`, `✓ edit`. The user can see which hand it
 * moved, not how many hands it **intends** to move — so there is no telling "is it nearly
 * done, or has it just gone off course and is digging itself in deeper and deeper". On the
 * tool lines those two look exactly alike, and they are the difference between "wait a
 * bit longer" and "hit esc, now".
 *
 * Only incidentally is it for the model: a written-down list makes it drop fewer steps in
 * long tasks. But that is a side effect, not the reason — if it were only for the model's
 * own note-keeping, it already has the whole history in its context.
 *
 * ── Why "overwrite the whole list" rather than "change the status of item 3" ──
 * An incremental interface needs both sides to agree on the indices into the same list,
 * and the model's indices are often wrong: it will change an item it **believes** is
 * third. Sending the whole list back costs a few dozen tokens, and what it buys is a list
 * that always equals the one in the model's head — never item 2 ticked in the UI while
 * the model is still working on it.
 *
 * ── Dropping the plan is its own call: `clear: true` ──
 * An empty list is still an error, deliberately: a model that forgets `items` must not
 * silently wipe the plan, so "no plan was written" and "the plan is gone" stay distinct.
 * But that left no legal way to drop a plan. Told "forget all that, keep it simple", a
 * live run hit the error and then wrote a one-step placeholder plan — which the pinned
 * row then showed for the rest of the session. So dropping is explicit: `clear: true`
 * and no items. The UI and latestPlan read the `cleared` metadata as "no plan now", so an
 * older list can't resurface from history either.
 *
 * ── No todoread ──
 * Upstream (Claude Code / opencode) has a pair of read/write tools. The read one is
 * redundant here: the list is what the model itself wrote last turn, right there in its
 * context. One more tool is one more fork in the road for the model to take. The one place
 * that stops holding is compaction: once the last todo call is folded away, the list
 * survives only as a clipped tool line the compaction model saw (compact.ts), plus
 * whatever its summary kept. If plans turn out to get lost there, that's when a read
 * action earns its place.
 */
import { z } from "zod"
import { note } from "../prompt/note.ts"
import { callHint } from "./hint.ts"
import type { ToolDef } from "./types.ts"
import { withoutWarning } from "./untrusted.ts"

export const TODO_STATUSES = ["pending", "active", "done"] as const
export type TodoStatus = (typeof TODO_STATUSES)[number]

/**
 * Other tools' vocabulary → ours.
 *
 * ── Why accept them, rather than error out and make it redo ──
 * `pending / in_progress / completed` is how other vendors' equivalent tools spell it,
 * and the model was trained on **all** of these tools together: it mixes the two APIs up
 * and sends `in_progress` out of muscle memory. The cost of an error is a whole wasted
 * turn (tool result → re-send the whole history → it sends the same list again with one
 * word changed), and all it buys is "maybe it'll remember next time" — and next time is a
 * new session.
 *
 * ★ They **go into the schema** (see StatusSchema), not accepted quietly on the side: what
 *   the JSON schema says is accepted and what is actually accepted must be one and the
 *   same thing. The three canonical ones come first, so writing from the first group is
 *   all the model needs to do. Only canonical values ever appear in storage and in the UI.
 */
const TODO_ALIASES: Readonly<Record<string, TodoStatus>> = {
  in_progress: "active",
  completed: "done",
}

const StatusSchema = z
  .enum([...TODO_STATUSES, ...Object.keys(TODO_ALIASES)] as [string, ...string[]])
  .transform((value) => (TODO_ALIASES[value] ?? value) as TodoStatus)

export interface TodoItem {
  text: string
  status: TodoStatus
}

/** Max items in one list. Any more and it isn't a plan, it's everything that came to mind */
const MAX_ITEMS = 20
/**
 * Max length of one item. An item must be scannable at a glance — detail that doesn't fit
 * belongs in the answer, not the plan
 */
const MAX_TEXT = 120

const Parameters = z.object({
  clear: z.boolean().optional().describe("true drops the plan. Send no items with it."),
  items: z
    .array(
      z.object({
        text: z.string().describe("The step in a few words: add the scrollbar column"),
        status: StatusSchema.describe('"active" is the step you are working on'),
      }),
    )
    .optional()
    .describe(`All steps in order, finished ones included. At most ${MAX_ITEMS}.`),
})

/** The synonyms are accepted from everyone and offered to no one */
const shown = (texts: { items: string; text: string; status?: string; clear: string }) => {
  const status = z.enum(TODO_STATUSES)
  return z.object({
    clear: z.boolean().optional().describe(texts.clear),
    items: z.array(z.object({
      text: z.string().describe(texts.text),
      status: texts.status ? status.describe(texts.status) : status,
    })).optional().describe(texts.items),
  })
}

type Args = z.infer<typeof Parameters>

const DESCRIPTION = `Shows the user your plan and how far you are. They see your tool calls, but not how much is still to come.

Use it for work of three or more steps that the user cannot foresee from their own request: a change in several files, a long investigation, anything that takes a while. Skip it for a question or a job of one or two calls.

- Write the plan before the first step. 3 to 7 steps, each a real piece of work; "tell the user" is not a step.
- Send the whole list every time; a step you leave out is gone. Exactly one step is "active".
- Mark a step done as soon as it is done, together with your next call. If the plan turns out wrong, rewrite it.`

export const TodoTool: ToolDef<Args> = {
  id: "todo",
  description: DESCRIPTION,
  parameters: Parameters,
  compact: {
    description: "Shows the user your plan for a job of three or more steps. Skip it for less. Write it before the first step, send the whole list every time, keep exactly one step active, and mark a step done as soon as it is.",
    parameters: shown({ items: "All steps in order, 3 to 7", text: "The step in a few words", clear: "true drops the plan" }),
  },
  catalog: "todo(items): show your plan",
  compactFrom: 64_000,

  async execute(args, ctx) {
    const items = normalize(args.items ?? [])
    if (args.clear === true) {
      if (items.length > 0) throw new Error("Send either clear: true (drop the plan) or items (replace it), not both.")
      await ctx.ask({ permission: "todo", patterns: ["*"] })
      ctx.metadata({ todos: [], cleared: true })
      return {
        output: "plan cleared",
        title: "cleared",
        metadata: { truncated: false, todos: [], cleared: true, done: 0, total: 0 },
      }
    }
    if (items.length === 0) throw new Error("items is required: send the whole plan, at least one step. To drop the plan, send clear: true instead.")
    // It goes through the permission gate so that "it can be denied" holds true — the tool
    // itself has no side effects, but a tool list you can't change is as awkward as a rule
    // saying "you can turn off everything except this"
    await ctx.ask({ permission: "todo", patterns: ["*"] })

    const done = items.filter((item) => item.status === "done").length
    const active = items.find((item) => item.status === "active")
    ctx.metadata({ todos: items })

    // The first line is for the **board** (see outcomeLine in render.ts: without a
    // dedicated metadata field it falls back to the output's first line); the lines after
    // it are for the model to check itself against
    const head = `plan: ${done}/${items.length} done${active ? ` · now: ${active.text}` : ""}`
    const body = planLines(items)
    return {
      output: [head, ...body].join("\n"),
      title: `${done}/${items.length}`,
      metadata: { truncated: false, todos: items, done, total: items.length },
    }
  },
}

/**
 * Tidy up the list the model gave.
 *
 * ── Why a second active is downgraded rather than rejected ──
 * The model occasionally marks two items as in progress. The cost of an error is one
 * wasted tool call this turn, and the gain is merely getting it to resend something
 * almost identical. Downgrading to pending has clear semantics: **the first one is what
 * it is doing now** — the order of the list is its own to begin with.
 */
function normalize(items: readonly { text: string; status: TodoStatus }[]): TodoItem[] {
  const out: TodoItem[] = []
  let seenActive = false
  for (const item of items.slice(0, MAX_ITEMS)) {
    const text = item.text.replaceAll(/\s+/g, " ").trim()
    if (text.length === 0) continue
    let status: TodoStatus = item.status
    if (status === "active") {
      if (seenActive) status = "pending"
      seenActive = true
    }
    out.push({ text: text.length > MAX_TEXT ? text.slice(0, MAX_TEXT - 1) + "…" : text, status })
  }
  return out
}

/** The list as the model reads it in todo's result; a mid-turn compaction hands it back the same way */
export function planLines(items: readonly TodoItem[]): string[] {
  return items.map((item) => `${mark(item.status)} ${item.text}`)
}

function mark(status: TodoStatus): string {
  return status === "done" ? "[x]" : status === "active" ? "[>]" : "[ ]"
}

/**
 * Read the list back out of the stored metadata.
 *
 * Resuming a session takes the same path: replay turns tool parts back into events, and
 * this turns them back into a list. So "pick up where we left off" brings back not just
 * the conversation but also that unfinished plan — which is exactly the first thing to
 * look at after picking back up.
 */
export function parseTodos(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return []
  const out: TodoItem[] = []
  for (const raw of value.slice(0, MAX_ITEMS)) {
    if (!raw || typeof raw !== "object") continue
    const record = raw as Record<string, unknown>
    const text = record["text"]
    const status = record["status"]
    if (typeof text !== "string" || text.length === 0) continue
    if (typeof status !== "string" || !(TODO_STATUSES as readonly string[]).includes(status)) continue
    out.push({ text, status: status as TodoStatus })
  }
  return out
}

/** Tool calls without a todo call before the plan reminder; see PlanNudge */
export const NUDGE_EVERY = 8

/**
 * The reminder appended to a tool result when an unfinished plan has gone quiet.
 *
 * ── Why the harness reminds instead of the description insisting harder ──
 * The description already says "mark a step done the moment it is finished". In a live
 * run the model wrote a 7-step plan, did six of them, and never ticked one: the pinned
 * row sat at the first step the whole time, and the user read the plan as broken. Heads
 * down in the work, a model doesn't go back to its list; a nudge at the right moment is
 * what Claude Code does too.
 *
 * ── Why it rides on a tool result, not a message of its own ──
 * A new user message mid-loop would move the loop boundary (loopStartIndex in
 * agent/to-model-messages.ts) and drop the thinking of the assistant turn whose tool
 * calls are still open, which Anthropic refuses. Appended to the output as it is
 * produced, it is stored that way, so history stays append-only and the cache holds.
 *
 * ★ Counted per tool call since the last todo call, and repeated at most every
 *   NUDGE_EVERY calls: often enough that a stale plan gets fixed, rare enough that a
 *   model working steadily through one long step isn't pestered. Only an unfinished plan
 *   is nudged; no plan, or a finished one, never is. Main agent only — a subagent's plan
 *   isn't shown to anyone.
 */
export class PlanNudge {
  private since = 0
  private remindedAt = 0

  constructor(private readonly plan: () => readonly TodoItem[]) {}

  /** Called after each tool call; returns the text to append, if any */
  after(toolId: string): string | undefined {
    if (toolId === "todo") {
      this.since = 0
      this.remindedAt = 0
      return undefined
    }
    this.since++
    const items = this.plan()
    if (items.length === 0 || items.every((item) => item.status === "done")) return undefined
    if (this.since < NUDGE_EVERY || this.since - this.remindedAt < NUDGE_EVERY) return undefined
    this.remindedAt = this.since
    return note(`The plan has not changed for ${this.since} tool calls. If a step is finished or the plan no longer fits, send it again with ${callHint("todo")}. If not, go on.`)
  }
}

/**
 * A tool output as the user should see it: without the plan reminder at its end. The
 * reminder is for the model; bash cards show the last lines of their output, and that is
 * exactly where it sits.
 */
export function withoutNudge(output: string): string {
  return withoutWarning(output.replace(/\n*<(plan-reminder|alfa-note)>(?:(?!<\1>)[\s\S])*<\/\1>\s*$/, ""))
}
