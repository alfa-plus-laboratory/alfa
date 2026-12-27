/**
 * Making room in a history that fills its window: for the terminal, a pipe, `-p`, a driven
 * session and every subagent alike, because the loop asks for it (LoopDeps.relieve).
 *
 * It used to hang on the interactive turn's end. One request easily takes thirty rounds, so a
 * long turn, a `-p` run and a subagent ran into the wall, and the wall was an error message.
 *
 * ── The cheap step first ──
 * Most of a history is old tool results: files that were changed since, output that was read
 * once. They are replaced by one line each, all in one go and only when that is enough for a
 * good while. Each time breaks the server's cache of the prompt from the first changed line
 * on, so doing it a little at every step would be the most expensive way. If it isn't
 * enough, the older part is folded into a summary (agent/compact.ts).
 *
 * ★ Nothing is ever deleted. A cleared result stays in the store next to the line that stands
 *   in for it, so recall and the next summary still read the original.
 */
import { resolve } from "node:path"
import { forgetReads } from "../fs/freshness.ts"
import type { ModelInfo } from "../llm/types.ts"
import type { MessageWithParts, ReasoningPart, ToolPart } from "../session/schema.ts"
import type { Store } from "../session/store.ts"
import { splitTurns } from "../session/turns.ts"
import { callHint, canCall } from "../tool/hint.ts"
import type { TodoItem } from "../tool/todo.ts"
import { applyCompaction, compactionMessage, unseenFrom, type CompactFn, type CompactResult } from "./compact.ts"
import { estimateTokens, promptSize, resultTokens, sentResult } from "./context.ts"
import type { Emitter, UIEvent } from "./events.ts"
import { contextLimits, type ContextLimits } from "./limits.ts"
import type { RelieveInput } from "./loop.ts"
import { latestPlan } from "./plan.ts"
import { compactionIndex, liveHistory, loopStartIndex } from "./to-model-messages.ts"

/** These many of the newest results stay, whatever they cost */
const KEEP_RESULTS = 3
/** Clearing alone is enough if it brings the prompt down to this share of compactAt */
const ROOM_AFTER_CLEARING = 0.7
/** What a result has to free to be worth a line that says it is gone */
const MIN_FREED = 60
/** A user who asks for it gets a summary of anything longer than one exchange */
const MIN_MESSAGES = 4

/** Whose results can be had again by the same call */
const REPEATABLE = new Set(["read", "grep", "glob", "webfetch", "websearch", "recall"])
/** The user's own words, and instructions the model is still working by */
const NEVER_CLEARED = new Set(["ask", "skill"])

export const CLEARED = "[Removed to save space. Call it again if you need it.]"

export interface ReliefDeps {
  store: Store
  emitter: Emitter<UIEvent>
  /** Tool paths are relative to it */
  cwd: string
  info(): ModelInfo
  /** Tokens of the system prompt and the tool list as they would be sent now */
  fixedTokens(): number
  /** Writes the summary. See createCompactor */
  compact: CompactFn
  /** False = the user turned it off. Default on */
  enabled?(): boolean
  /** See PinnedState.lines */
  lines?(): readonly string[]
  /** The plan as it stands, if somebody keeps it. Default: read from the history */
  plan?(): readonly TodoItem[]
  /** The history the model gets is another one now: a reported prompt size no longer holds */
  changed?(sessionID: string): void
}

export interface FoldInput {
  sessionID: string
  trigger: "manual" | "auto"
  /** While a turn is running, which holds the screen */
  midTurn: boolean
  focus?: string
  signal?: AbortSignal
  /** What the window holds now, for the record */
  promptTokens?: number
  /** See RelieveInput.window */
  window?: number
}

export type FoldOutcome =
  /** Too little to fold. No event was sent */
  | { status: "nothing" }
  | { status: "failed"; reason: string }
  | { status: "done"; folded: number; kept: number; freed: number }

export interface Relief {
  relieve(input: RelieveInput): Promise<"freed" | "nothing" | "off">
  /** Fold into a summary now, whatever the window holds */
  fold(input: FoldInput): Promise<FoldOutcome>
}

export function createRelief(deps: ReliefDeps): Relief {
  const { store, emitter } = deps

  const sizeOf = (sessionID: string, fixed: number): number => promptSize(store.listLive(sessionID), deps.info(), fixed).tokens

  const fold = async (input: FoldInput): Promise<FoldOutcome> => {
    const { sessionID, signal } = input
    const history = store.listAll(sessionID)
    if (input.trigger === "manual" && history.length - compactionIndex(history) < MIN_MESSAGES) return { status: "nothing" }
    const fixed = deps.fixedTokens(), info = deps.info()
    const tokensBefore = input.promptTokens ?? sizeOf(sessionID, fixed)
    const about = { sessionID, trigger: input.trigger, midTurn: input.midTurn, tokensBefore }
    if (unseenFrom(liveHistory(history).messages) < 2) return { status: "nothing" }

    emitter.emit({ type: "compaction.start", ...about })
    // A start without an end would leave every front end waiting for one
    const result = await deps.compact(history, {
      fixedTokens: fixed, ...(signal ? { signal } : {}), ...(input.focus ? { focus: input.focus } : {}), ...(input.window ? { window: input.window } : {}),
    }).catch((error: unknown): CompactResult =>
      ({ text: "", failed: error instanceof Error ? error.message : String(error), dropped: 0, folded: 0, kept: 0 }))
    if (result.failed || result.text.length === 0) {
      const reason = signal?.aborted ? "interrupted" : result.failed ?? "empty summary"
      emitter.emit({ type: "compaction.end", ...about, tokensAfter: tokensBefore, failed: reason })
      return { status: "failed", reason }
    }

    const items = deps.plan?.() ?? latestPlan(history), plan = items.some((item) => item.status !== "done") ? items : []
    const rendered = compactionMessage(history, result, withWindow(info, input.window), { lines: deps.lines?.() ?? [], plan })
    applyCompaction(store, sessionID, result.text, {
      folded: result.folded, tokensBefore, ...(result.keptFrom ? { keptFrom: result.keptFrom } : {}),
    }, { rendered, plan, after: history.at(-1)! })
    settle(sessionID)
    const tokensAfter = sizeOf(sessionID, fixed)
    emitter.emit({ type: "compaction.end", ...about, tokensAfter, folded: result.folded, kept: result.kept, summary: result.text })
    return { status: "done", folded: result.folded, kept: result.kept, freed: Math.max(0, tokensBefore - tokensAfter) }
  }

  /**
   * What the model can no longer see counts as not read. A summary often says "next: change X
   * to Y in foo.ts", and an edit made from that sentence lands wherever it happens to fit.
   */
  const settle = (sessionID: string): void => {
    forgetReads(sessionID, readable(liveHistory(store.listLive(sessionID)).messages, deps.cwd))
    deps.changed?.(sessionID)
  }

  const clear = (sessionID: string, clearing: Clearing, tokensBefore: number): void => {
    const at = Date.now()
    store.transaction(() => {
      for (const { part, text } of clearing.results) store.upsertPart({ ...part, cleared: { at, text } })
      for (const part of clearing.thinking) store.upsertPart({ ...part, cleared: { at } })
    })
    settle(sessionID)
    emitter.emit({ type: "results.cleared", sessionID, results: clearing.results.length, tokensBefore, tokensAfter: Math.max(0, tokensBefore - clearing.freed) })
  }

  const relieve = async (input: RelieveInput): Promise<"freed" | "nothing" | "off"> => {
    if (deps.enabled?.() === false) return "off"
    const { sessionID, promptTokens } = input
    const info = withWindow(deps.info(), input.window), limits = contextLimits(info.limit)
    if (limits.compactAt === 0) return "nothing"
    const history = store.listAll(sessionID), live = liveHistory(history).messages
    const fixed = input.fixedTokens ?? deps.fixedTokens()
    // Where the server counted, it counted with its own tokenizer; ours may be off by a third
    const estimated = promptSize(live, { ...info, ref: { providerID: "", modelID: "" } }, fixed).tokens
    const scale = Math.min(2, Math.max(0.6, promptTokens / Math.max(1, estimated)))

    const clearing = clearable(history, live, info)
    const enough = promptTokens - clearing.freed * scale <= limits.compactAt * ROOM_AFTER_CLEARING
    if (clearing.freed > 0 && enough) {
      clear(sessionID, clearing, promptTokens)
      return "freed"
    }

    const folded = await fold({
      sessionID, trigger: "auto", midTurn: input.idle !== true,
      signal: input.signal, promptTokens, ...(input.window ? { window: input.window } : {}),
    })
    // Stopped by the user, which holds for the cheap step too
    if (input.signal.aborted || (folded.status === "failed" && folded.reason === "interrupted")) return "nothing"
    let freed = folded.status === "done" ? folded.freed : 0
    // No summary, for whatever reason: what the cheap step can do is still better than nothing
    if (folded.status !== "done" && clearing.freed > 0) {
      clear(sessionID, clearing, promptTokens)
      freed = clearing.freed
    }
    const shortened = shorten(sessionID, limits, fixed, scale)
    return freed + shortened >= MIN_FREED ? "freed" : "nothing"
  }

  /**
   * Results the model hasn't seen yet are never taken away, but several large ones in one
   * reply can be more than the window. Then each is cut to its share: a part of eight files
   * is a start, a refused request is the end.
   */
  const shorten = (sessionID: string, limits: ContextLimits, fixed: number, scale: number): number => {
    const live = liveHistory(store.listLive(sessionID)).messages
    const last = live.findLast((entry) => entry.info.role === "assistant")
    if (!last || unseenFrom(live) === live.length) return 0
    const parts = last.parts.filter((part): part is ToolPart => part.type === "tool" && part.state.status !== "pending")
    const sizes = parts.map((part) => resultTokens(sentResult(part)))
    const total = sizes.reduce((sum, size) => sum + size, 0)
    // Half of a full reply is the least that lets it do something with them
    const room = Math.floor((limits.context - limits.maxOutput / 2) / scale) - (sizeOf(sessionID, fixed) - total)
    if (total <= room) return 0
    const share = fairShare(sizes, room)
    if (share < 100) return 0
    const at = Date.now()
    let freed = 0
    store.transaction(() => {
      for (const [index, part] of parts.entries()) {
        if (sizes[index]! <= share) continue
        const text = cutTo(sentResult(part), share, part.tool === "bash" || part.tool === "job" ? "end" : "start")
        freed += sizes[index]! - resultTokens(text)
        store.upsertPart({ ...part, cleared: { at, text } })
      }
    })
    settle(sessionID)
    return freed
  }

  return { relieve, fold }
}

function withWindow(info: ModelInfo, window: number | undefined): ModelInfo {
  return window === undefined || window >= info.limit.context ? info : { ...info, limit: { ...info.limit, context: window } }
}

// ─────────────────────────────────────────────── The cheap step

interface Clearing {
  results: Array<{ part: ToolPart; text: string }>
  thinking: ReasoningPart[]
  /** Tokens, estimated */
  freed: number
}

/**
 * Old results that can go: all but the newest few, never one the model hasn't had yet, and
 * never the call itself. What stands in for it depends on whether the call may be made again.
 *
 * The thinking in front of the oldest result that stays goes with them. On a local model
 * it is as large as the results, and it explained steps that are done. Signed thinking is
 * left alone: Anthropic refuses a tool loop in which some of it is missing.
 */
export function clearable(history: MessageWithParts[], live: MessageWithParts[], info: Pick<ModelInfo, "keepReasoning">): Clearing {
  const out: Clearing = { results: [], thinking: [], freed: 0 }
  const unseen = unseenFrom(live)
  const results = live.slice(0, unseen).flatMap((entry, index) =>
    entry.parts.flatMap((part) => part.type === "tool" && part.state.status !== "pending" && part.state.status !== "running" ? [{ part, index }] : []))
  const newer = live.slice(unseen).reduce((sum, entry) => sum + entry.parts.filter((part) => part.type === "tool").length, 0)
  const old = results.slice(0, Math.max(0, results.length - Math.max(0, KEEP_RESULTS - newer)))
  if (old.length === 0) return out

  const turns = splitTurns(history)
  const turnOf = new Map(turns.flatMap((turn) => turn.messages.map((entry) => [entry.info.id, turn.number] as const)))
  for (const { part } of old) {
    if (NEVER_CLEARED.has(part.tool)) continue
    const text = repeatable(part) ? CLEARED : clearedAction(turnOf.get(part.messageID))
    const freed = resultTokens(sentResult(part)) - resultTokens(text)
    if (freed < MIN_FREED) continue
    out.results.push({ part, text })
    out.freed += freed
  }
  const start = loopStartIndex(live)
  for (let index = 0; index < (results[old.length]?.index ?? unseen); index++) {
    if (info.keepReasoning !== "all" && index <= start) continue
    for (const part of live[index]!.parts) {
      if (part.type !== "reasoning" || part.cleared || part.signature || part.text.length === 0) continue
      out.thinking.push(part)
      out.freed += estimateTokens(part.text)
    }
  }
  return out
}

/** A deferred tool runs through more_tools, which has its name as an argument */
function repeatable(part: ToolPart): boolean {
  if (part.tool !== "more_tools") return REPEATABLE.has(part.tool)
  const input = "input" in part.state ? part.state.input as { name?: unknown } | undefined : undefined
  return typeof input?.name === "string" && REPEATABLE.has(input.name)
}

/** ★ "Call it again" behind a commit or a migration asks for a second one */
function clearedAction(turn: number | undefined): string {
  const recall = turn !== undefined && canCall("recall") ? ` ${callHint("recall")} with turn ${turn} shows it.` : ""
  return `[Output removed to save space. This already ran: do not run it again only to see the output.${recall}]`
}

/** Files whose content the model can still see: a read that was kept whole, or what it wrote */
function readable(live: readonly MessageWithParts[], cwd: string): Set<string> {
  const paths = new Set<string>()
  for (const entry of live) {
    for (const part of entry.parts) {
      if (part.type !== "tool" || part.cleared || part.state.status !== "completed" || (part.tool !== "read" && part.tool !== "write")) continue
      const path = (part.state.input as { filePath?: unknown } | undefined)?.filePath
      if (typeof path === "string") paths.add(resolve(cwd, path))
    }
  }
  return paths
}

/** The largest cap under which all of them fit together. The small ones stay whole */
function fairShare(sizes: readonly number[], room: number): number {
  let left = Math.max(0, room), waiting = sizes.length
  for (const size of [...sizes].sort((a, b) => a - b)) {
    const share = Math.floor(left / waiting)
    if (size > share) return share
    left -= size
    waiting--
  }
  return Infinity
}

function cutTo(text: string, tokens: number, keep: "start" | "end"): string {
  const lines = text.split("\n"), taken: string[] = []
  // For the line that says so
  let left = tokens - 35
  for (const line of keep === "start" ? lines : lines.toReversed()) {
    left -= resultTokens(line) + 0.4
    if (left < 0) break
    taken.push(line)
  }
  if (taken.length === 0) {
    const chars = Math.max(0, (tokens - 35) * 2)
    return keep === "start" ? `${text.slice(0, chars)}\n(Cut to fit. Ask for a smaller part.)` : `(Cut to fit. Ask for a smaller part.)\n${text.slice(-chars)}`
  }
  const said = `(Cut to fit: the ${keep === "start" ? "first" : "last"} ${taken.length} of ${lines.length} lines are here. Ask for a smaller part.)`
  return keep === "start" ? [...taken, said].join("\n") : [said, ...taken.toReversed()].join("\n")
}
