/**
 * What the loop does about a reply that gets the work nowhere: the same call again, a call
 * written as text, no answer at all, an answer or a call cut off by the output limit,
 * thinking without an end.
 *
 * Large models do this rarely, small ones all the time, and every one of these used to end
 * the turn as if it had been answered, or to run until the step limit. The program tells the
 * model what happened, in a note or in place of the result, and the turn goes on.
 *
 * ★ Every recovery has a hard limit, counted in a row: one step that got somewhere starts it
 *   over. Counted over the whole turn, a long turn with three slips in eighty steps would
 *   end as a failure. After the limit the turn stops with a verdict that names it.
 */
import { isFastPath } from "../permission/auto/fastpath.ts"
import { note } from "../prompt/note.ts"
import type { ToolContext, ToolDef, ToolResult } from "../tool/types.ts"
import type { RecoveryKind } from "./events.ts"
import type { Verdict } from "./loop.ts"

/** How often in a row the turn goes on after it */
export const RECOVERY_LIMITS = {
  repeat: 4,
  "leaked-call": 2,
  /** Per step; after THINKING_OFF_AFTER of them it stays off for the turn */
  thinking: 1,
  empty: 2,
  truncated: 2,
  "cut-call": 3,
} as const satisfies Record<RecoveryKind, number>

export const THINKING_OFF_AFTER = 2

/** The verdict of a turn that gave up on it */
export const GIVEN_UP: Record<Exclude<RecoveryKind, "thinking">, Verdict> = {
  repeat: "loop", "leaked-call": "leaked-tool-call", empty: "empty", truncated: "truncated", "cut-call": "truncated",
}

export const LEAKED_NOTE = note("Your last reply had a tool call inside ordinary text, so nothing ran. Make the call again on its own.")
export const EMPTY_NOTE = note("Your last reply was empty. Make the next tool call, or give your answer if the work is done.")
const TRUNCATED = "Your last reply was cut off by the length limit. Go on from where it stopped."
export const truncatedNote = (again: boolean): string => note(`${TRUNCATED}${again ? " Be brief." : ""}`)
export const isTruncatedNote = (text: string): boolean => text.includes(TRUNCATED)

export const NO_STEPS_LEFT = "This turn has no steps left, so this did not run. Answer with text."

/** For a call whose arguments the output limit cut off. The arguments aren't repeated: they can be a whole file */
export function cutCall(tool: string, chars: number | undefined): string {
  const where = chars ? ` after about ${chars} characters` : ""
  const parts = tool === "write" ? " Create the file with the first part, then add each next part with edit, with the last lines of the file as oldString." : ""
  return `${tool} did not run and nothing changed: the call was cut off${where}, because it was too long. Make it smaller.${parts}`
}

/** For the other calls of that reply */
export const cutSibling = (tool: string): string => `${tool} did not run, because the reply it was part of was cut off. Send it again.`

// ─────────────────────────────────────────────── Repeated calls

const SAME_RESULT = "(You made this same call before, and the result is the same. Use it, or change the call.)"
const NOT_AGAIN = "Not run: you have made this exact call before, and the result does not change. Use what you have, or try something else: another file or range, another pattern, or say what stops you."
const BACK_AND_FORTH = "Not run: your last calls went back and forth between the same two without changing anything. Say in one sentence what you still need to know, then find it another way."

/** The same call this many times in all is the end of the turn */
const MAX_ATTEMPTS = 5
const WINDOW = 8

/** Waiting is what it is for: the same question to a running job has a new answer each time */
const EXEMPT = new Set(["job"])
const EDITS = new Set(["edit", "write", "apply_patch"])
/** Cheap and harmless to run once more, so a third time is checked and not assumed */
const LOOKS = new Set(["read", "grep", "glob"])

interface Call {
  /** Whose result the model has in front of it. Forgotten when that one is cleared */
  callID: string
  result: string
  /** How often this very result came back, up to two */
  same: number
  refused: number
  running?: Promise<ToolResult>
}

/**
 * Tells a call that is made again, with the same result, from one that asks a second time
 * because something changed. One per turn.
 *
 * ★ What counts as "something changed": a successful edit, and any other call that can change
 *   something and wasn't made before in this turn. Tests that fail the same way after three
 *   different attempts at a fix are work, not a loop, also when the fix was a `sed`.
 */
export class RepeatGuard {
  private calls = new Map<string, Call>()
  private recent: string[] = []
  private wentBackAndForth = false
  private over = false

  constructor(private readonly onRepeat?: (attempt: number) => void) {}

  /** The model keeps making the same call whatever it is told */
  get looped(): boolean {
    return this.over
  }

  wrap(def: ToolDef<any>): ToolDef<any> {
    if (EXEMPT.has(def.id)) return def
    return { ...def, execute: (args, ctx) => this.run(def, args, ctx) }
  }

  /** @param visible Calls whose results the model still has. Asking for the others again is no repeat */
  forget(visible: ReadonlySet<string>): void {
    for (const [key, call] of this.calls) if (!call.running && !visible.has(call.callID)) this.calls.delete(key)
  }

  private async run(def: ToolDef<any>, args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const key = `${def.id} ${stable(args)}`
    const seen = this.calls.get(key)
    // Twice in one reply: run once, and both get the result
    if (seen?.running) {
      const result = await seen.running
      return { ...result, output: `${result.output}\n\n${SAME_RESULT}` }
    }
    this.checkBackAndForth(key)
    this.recent = [...this.recent, key].slice(-WINDOW)

    const again = seen !== undefined && seen.same + seen.refused >= 2
    if (again && !LOOKS.has(def.id)) throw this.refuse(seen)

    const call: Call = seen ?? { callID: ctx.callID, result: "", same: 0, refused: 0 }
    this.calls.set(key, call)
    const running = def.execute(args, ctx)
    call.running = running
    let result: ToolResult
    try {
      result = await running
    } catch (error) {
      if (ctx.abortSignal.aborted || !(error instanceof Error)) throw error
      if (!this.sameAgain(call, ctx.callID, `error ${normal(error.message)}`)) throw error
      if (again) throw this.refuse(call)
      this.onRepeat?.(2)
      error.message = `${error.message}\n\n${SAME_RESULT}`
      throw error
    } finally {
      delete call.running
    }
    if (!this.sameAgain(call, ctx.callID, normal(result.output))) {
      if (EDITS.has(def.id) || (seen === undefined && this.changes(def, args, ctx))) this.reset(key)
      return result
    }
    if (again) throw this.refuse(call)
    this.onRepeat?.(2)
    return { ...result, output: `${result.output}\n\n${SAME_RESULT}` }
  }

  /** Books the result. True when it is the one that is already there */
  private sameAgain(call: Call, callID: string, result: string): boolean {
    const repeated = call.same > 0 && call.result === result
    // Refusals count on from two, however often a look was run once more to check
    Object.assign(call, { callID, result, same: repeated ? 2 : 1, refused: repeated ? call.refused : 0 })
    return repeated
  }

  private refuse(call: Call): RepeatedCallError {
    call.refused++
    const attempt = 2 + call.refused
    this.onRepeat?.(attempt)
    if (attempt >= MAX_ATTEMPTS) this.over = true
    return new RepeatedCallError(NOT_AGAIN)
  }

  private checkBackAndForth(key: string): void {
    const last = [...this.recent, key].slice(-WINDOW)
    if (last.length < WINDOW || new Set(last).size !== 2) return
    this.recent = []
    // Told once, and it did it again
    if (this.wentBackAndForth) this.over = true
    this.wentBackAndForth = true
    this.onRepeat?.(3)
    throw new RepeatedCallError(BACK_AND_FORTH)
  }

  private changes(def: ToolDef<any>, args: unknown, ctx: ToolContext): boolean {
    // It runs another tool, or describes one
    const { name, arguments: given } = args as { name?: unknown; arguments?: unknown }
    if (def.id === "more_tools") return given !== undefined && !QUIET.has(String(name))
    if (def.id !== "bash") return !QUIET.has(def.id)
    const command = (args as { command?: unknown }).command
    return typeof command !== "string" || !isFastPath({ permission: "bash", patterns: [command], metadata: { command, workdir: ctx.cwd } }, ctx.root)
  }

  private reset(except: string): void {
    for (const [key, call] of this.calls) if (key !== except && !call.running) this.calls.delete(key)
    this.recent = [except]
  }
}

/** Change nothing that a later call could see */
const QUIET = new Set(["read", "grep", "glob", "webfetch", "websearch", "recall", "context", "environment", "todo", "skill", "ask"])

export class RepeatedCallError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RepeatedCallError"
  }
}

/** The same whatever order the keys came in */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, each: unknown) =>
    each && typeof each === "object" && !Array.isArray(each)
      ? Object.fromEntries(Object.entries(each).sort(([a], [b]) => (a < b ? -1 : 1)))
      : each) ?? ""
}

/** Without the times, or no command would ever give the same result twice */
function normal(output: string): string {
  return output.replace(/\d+(?:\.\d+)?\s?(?:ms|s|sec|secs|seconds|min)\b/g, "#").trim()
}

// ─────────────────────────────────────────────── Replies without an end

const TAIL = 600
const TIMES = 3
const LOOK_BACK = 6_000
const LOOK_EVERY = 300

/**
 * Notices a reply that has begun to go round in circles, while it streams: the last 600
 * characters have been there twice before. Without it the reply ends when the output limit
 * does, minutes later on a slow machine, and holds nothing.
 */
export class EndlessWatch {
  private text = new Map<string, string>()
  private unread = 0
  private thought = 0

  /** @param thinkingChars Longest stretch of thinking in one reply. Infinity = no limit */
  constructor(private readonly thinkingChars: number = Infinity) {}

  /** The reply began again */
  reset(): void {
    this.text.clear()
    this.unread = this.thought = 0
  }

  /** @returns true when it is time to stop reading */
  add(kind: "text" | "reasoning", delta: string): boolean {
    if (kind === "reasoning") {
      this.thought += delta.length
      if (this.thought > this.thinkingChars) return true
    }
    const text = ((this.text.get(kind) ?? "") + delta).slice(-LOOK_BACK)
    this.text.set(kind, text)
    this.unread += delta.length
    if (this.unread < LOOK_EVERY) return false
    this.unread = 0
    if (text.length < TAIL * TIMES) return false
    const tail = text.slice(-TAIL)
    let end = text.length
    for (let count = 0; count < TIMES; count++) {
      if (end < TAIL) return false
      end = text.lastIndexOf(tail, end - TAIL)
      if (end < 0) return false
    }
    return true
  }
}
