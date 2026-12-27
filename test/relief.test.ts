/**
 * Making room (agent/auto-compact.ts) on histories built by hand: what is taken away, what
 * never is, and that nothing of it is lost. The whole way from a request to a server is in
 * compact-mid-turn.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { clearable, CLEARED, createRelief, type ReliefDeps } from "../src/agent/auto-compact.ts"
import { createCompactor, type CompactFn } from "../src/agent/compact.ts"
import { resultTokens } from "../src/agent/context.ts"
import { Emitter, type UIEvent } from "../src/agent/events.ts"
import type { RelieveInput } from "../src/agent/loop.ts"
import { findUnpairedToolCalls, toLLMMessages } from "../src/agent/to-model-messages.ts"
import { assertFresh, forgetReads, noteRead } from "../src/fs/freshness.ts"
import type { LLMEvent, LLMMessage, ModelInfo } from "../src/llm/types.ts"
import { newMessageID, newPartID, newSessionID } from "../src/session/id.ts"
import type { Part, ToolPart } from "../src/session/schema.ts"
import { Store } from "../src/session/store.ts"
import { renderTurn, splitTurns } from "../src/session/turns.ts"
import { INFO, MODEL } from "./helpers/scripted.ts"

let clean: Array<() => void> = []
afterEach(() => { for (const each of clean.reverse()) each(); clean = [] })

interface Session { store: Store; id: string; events: UIEvent[]; emitter: Emitter<UIEvent> }

function session(path = ":memory:"): Session {
  const store = new Store(path), id = newSessionID(), events: UIEvent[] = [], emitter = new Emitter<UIEvent>()
  store.createSession(id, "/tmp")
  emitter.on((event) => events.push(event))
  clean.push(() => store.close())
  return { store, id, events, emitter }
}

// One millisecond apart, or two messages have the same place in the history
let clock = 1_000_000
const tick = (): number => ++clock

function say(s: Session, text: string, synthetic = false): string {
  const id = newMessageID(), timeCreated = tick()
  s.store.upsertMessage({ id, sessionID: s.id, role: "user", timeCreated })
  s.store.upsertPart({ id: newPartID(), sessionID: s.id, messageID: id, timeCreated, type: "text", text, ...(synthetic ? { synthetic } : {}) })
  return id
}

interface Call { tool: string; input?: unknown; output?: string; error?: string; metadata?: Record<string, unknown> }

function reply(s: Session, parts: { thinking?: string; signature?: string; text?: string; calls?: Call[]; prompt?: number }): string {
  const id = newMessageID(), timeCreated = tick(), base = () => ({ id: newPartID(), sessionID: s.id, messageID: id, timeCreated: tick() })
  const parentID = s.store.listAll(s.id).findLast((entry) => entry.info.role === "user")!.info.id
  s.store.upsertMessage({
    id, sessionID: s.id, role: "assistant", parentID, ...MODEL, cost: 0, timeCreated, timeCompleted: timeCreated, finish: "stop",
    ...(parts.prompt ? { tokens: { input: parts.prompt, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } } : {}),
  })
  if (parts.thinking) s.store.upsertPart({ ...base(), type: "reasoning", text: parts.thinking, ...(parts.signature ? { signature: parts.signature } : {}) })
  if (parts.text) s.store.upsertPart({ ...base(), type: "text", text: parts.text })
  for (const call of parts.calls ?? []) {
    const about = { input: call.input ?? {}, metadata: call.metadata ?? {}, time: { start: 1, end: 2 } }
    s.store.upsertPart({ ...base(), type: "tool", callID: `call_${newPartID()}`, tool: call.tool, state: call.error !== undefined ? { status: "error", error: call.error, ...about } : { status: "completed", output: call.output ?? "", ...about } } as Part)
  }
  return id
}

const summarizer = (text: string | (() => string)): CompactFn => createCompactor({
  model: () => MODEL, info: () => INFO, language: () => "en",
  stream: () => ({ info: INFO, events: (async function* (): AsyncGenerator<LLMEvent> {
    yield { type: "text-start", id: "t" }
    yield { type: "text-delta", id: "t", text: typeof text === "string" ? text : text() }
    yield { type: "text-end", id: "t" }
    yield { type: "step-finish", finishReason: "stop", tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }
  })() }),
})

function relief(s: Session, deps: Partial<ReliefDeps> = {}) {
  const made = createRelief({ store: s.store, emitter: s.emitter, cwd: "/tmp", info: () => INFO, fixedTokens: () => 4_000, compact: summarizer("GOAL: the goal"), ...deps })
  return {
    ...made,
    relieve: (promptTokens: number, input: Partial<RelieveInput> = {}) =>
      made.relieve({ sessionID: s.id, reason: "pressure", promptTokens, signal: new AbortController().signal, ...input }),
  }
}

/** About `tokens` tokens of output that isn't the same twice */
let line = 0
const output = (tokens: number): string => Array.from({ length: Math.ceil((tokens * 3.1) / 27) }, () => `line ${1_000_000 + ++line} of the output\n`).join("")

const tools = (s: Session): ToolPart[] => s.store.listAll(s.id).flatMap((entry) => entry.parts.filter((part): part is ToolPart => part.type === "tool"))
const sent = (s: Session): LLMMessage[] => toLLMMessages(s.store.listLive(s.id), { model: MODEL })
const results = (s: Session): string[] => sent(s).flatMap((message) => message.role === "tool" ? message.content.map((part) => part.output) : [])

// ─────────────────────────────────────────────── The cheap step

describe("old results go first", () => {
  test("★ all but the newest three, in one go; what stands in for them depends on what the call did", async () => {
    const s = session()
    say(s, "fix it")
    const old: Call[] = [
      { tool: "read", input: { filePath: "a.ts" }, output: output(4_000) },
      { tool: "bash", input: { command: "git commit" }, output: output(4_000) },
      { tool: "edit", input: { filePath: "a.ts" }, error: output(3_000) },
      { tool: "ask", output: `The user chose: ${output(300)}` },
      { tool: "skill", output: output(300) },
      { tool: "more_tools", input: { name: "webfetch" }, output: output(500) },
      { tool: "glob", output: "a.ts" },
    ]
    for (const call of old) reply(s, { calls: [call] })
    for (let i = 0; i < 3; i++) reply(s, { calls: [{ tool: "read", input: { filePath: `new${i}.ts` }, output: output(900) }] })

    expect(await relief(s).relieve(24_000)).toBe("freed")

    const got = results(s)
    const gone = "[Output removed to save space. This already ran: do not run it again only to see the output."
    expect(got[0]).toBe(CLEARED)
    expect(got[1]).toStartWith(gone)
    expect(got[2]).toStartWith(gone)
    // The user's answer, instructions still in force, and what isn't worth a line
    expect(got[3]).toStartWith("The user chose")
    expect(got[4]!.length).toBeGreaterThan(500)
    expect(got[5]).toBe(CLEARED)
    expect(got[6]).toBe("a.ts")
    for (const text of got.slice(7)) expect(text.length).toBeGreaterThan(2_000)
    expect(s.events.map((event) => event.type)).toEqual(["results.cleared"])
    expect(s.events[0]).toMatchObject({ results: 4, tokensBefore: 24_000 })
  })

  test("★ nothing is lost: the original is in the store, and read from there after a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alfa-relief-")), path = join(dir, "alfa.db")
    clean.push(() => rmSync(dir, { recursive: true, force: true }))
    const s = session(path)
    say(s, "look")
    const first = output(9_000)
    reply(s, { calls: [{ tool: "bash", input: { command: "make" }, output: first }] })
    for (let i = 0; i < 4; i++) reply(s, { calls: [{ tool: "bash", output: output(1_500) }] })
    expect(await relief(s).relieve(24_000)).toBe("freed")

    const again = new Store(path)
    clean.push(() => again.close())
    const live = again.listLive(s.id)
    expect(JSON.stringify(toLLMMessages(live, { model: MODEL }))).not.toContain(first.slice(0, 200).replaceAll("\n", "\\n"))
    const state = tools({ ...s, store: again })[0]!.state
    expect(state.status === "completed" && state.output).toBe(first)
    expect(renderTurn(splitTurns(again.listAll(s.id))[0]!)).toContain(first.slice(0, 200))
  })

  test("★ a file whose content is gone counts as not read, one still in view stays read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alfa-relief-"))
    clean.push(() => rmSync(dir, { recursive: true, force: true }))
    const s = session(), old = join(dir, "old.ts"), fresh = join(dir, "new.ts")
    say(s, "look")
    for (const path of [old, fresh]) await Bun.write(path, "x")
    reply(s, { calls: [{ tool: "read", input: { filePath: old }, output: output(12_000) }] })
    for (let i = 0; i < 2; i++) reply(s, { calls: [{ tool: "bash", output: output(500) }] })
    reply(s, { calls: [{ tool: "read", input: { filePath: "new.ts" }, output: output(500) }] })
    for (const path of [old, fresh]) noteRead(s.id, path)
    clean.push(() => forgetReads(s.id))
    expect(await relief(s, { cwd: dir }).relieve(24_000)).toBe("freed")
    assertFresh(s.id, fresh, "new.ts", "edit")
    expect(() => assertFresh(s.id, old, "old.ts", "edit")).toThrow("you have not read old.ts in this session")
  })

  test("thinking of the same steps goes with them, unless it is signed", () => {
    const s = session()
    say(s, "go")
    for (let i = 0; i < 5; i++) reply(s, { thinking: "why ".repeat(300), ...(i === 1 ? { signature: "sig" } : {}), calls: [{ tool: "read", output: output(500) }] })
    const history = s.store.listAll(s.id)
    const clearing = clearable(history, history, INFO)
    expect(clearing.results).toHaveLength(2)
    expect(clearing.thinking).toHaveLength(1)
    const thoughts = () => sent(s).flatMap((message) => message.role === "assistant" ? message.content.filter((part) => part.type === "reasoning") : []).length
    expect(thoughts()).toBe(5)
    s.store.upsertPart({ ...clearing.thinking[0]!, cleared: { at: 1 } })
    expect(thoughts()).toBe(4)
  })

  test("not enough by a hair, or nothing worth it: a summary instead", async () => {
    const s = session()
    say(s, "go")
    for (let i = 0; i < 6; i++) reply(s, { text: "a long thought ".repeat(400), calls: [{ tool: "read", output: output(700) }] })
    expect(await relief(s).relieve(24_000)).toBe("freed")
    expect(s.events.map((event) => event.type)).toEqual(["compaction.start", "compaction.end"])
    expect(sent(s)[0]).toMatchObject({ role: "user", content: [{ type: "text", text: expect.stringContaining("GOAL: the goal") }] })
  })
})

// ─────────────────────────────────────────────── When it can't be done

test("no summary to be had: what the cheap step can do is done all the same", async () => {
  const s = session()
  say(s, "go")
  for (let i = 0; i < 6; i++) reply(s, { text: "a long thought ".repeat(400), calls: [{ tool: "read", output: output(700) }] })
  expect(await relief(s, { compact: summarizer("") }).relieve(24_000)).toBe("freed")
  expect(s.events.map((event) => event.type)).toEqual(["compaction.start", "compaction.end", "results.cleared"])
  // A second time there is nothing left
  expect(await relief(s, { compact: summarizer("") }).relieve(24_000)).toBe("nothing")
})

test("turned off, or stopped by the user, nothing is touched", async () => {
  const s = session()
  say(s, "go")
  for (let i = 0; i < 6; i++) reply(s, { text: "a long thought ".repeat(400), calls: [{ tool: "read", output: output(700) }] })
  const before = JSON.stringify(s.store.listAll(s.id))
  expect(await relief(s, { enabled: () => false }).relieve(24_000)).toBe("off")
  expect(s.events).toEqual([])
  expect(await relief(s).relieve(24_000, { signal: AbortSignal.abort() })).toBe("nothing")
  expect(JSON.stringify(s.store.listAll(s.id))).toBe(before)
})

test("★ one reply that read more than the window holds: every result is cut to its share, the small ones not", async () => {
  const s = session()
  say(s, "read all of them")
  reply(s, { calls: [...Array.from({ length: 8 }, (_, i) => ({ tool: i === 3 ? "bash" : "read", output: output(6_000) })), { tool: "read", output: "short" }] })
  expect(await relief(s).relieve(52_000)).toBe("freed")
  const got = results(s)
  expect(got.at(-1)).toBe("short")
  const sizes = got.slice(0, 8).map(resultTokens)
  expect(Math.min(...sizes)).toBeGreaterThan(1_000)
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(26_000)
  expect(got[0]).toMatch(/\(Cut to fit: the first \d+ of \d+ lines are here\. Ask for a smaller part\.\)$/)
  // What a command said at its end is what counts
  expect(got[3]).toStartWith("(Cut to fit: the last ")
  // Read once, they are old results like any other
  say(s, "and now?")
  for (let i = 0; i < 3; i++) reply(s, { calls: [{ tool: "read", output: output(300) }] })
  expect(clearable(s.store.listAll(s.id), s.store.listLive(s.id), INFO).results).toHaveLength(8)
})

test("the plan and the user's words come along into every next compaction", async () => {
  const s = session()
  say(s, "add the --json flag")
  reply(s, { calls: [{ tool: "todo", metadata: { todos: [{ text: "write the parser", status: "active" }] }, output: "ok" }] })
  for (let i = 0; i < 4; i++) reply(s, { text: "done a bit" })
  const r = relief(s)
  for (let round = 0; round < 2; round++) {
    expect(await r.fold({ sessionID: s.id, trigger: "manual", midTurn: false })).toMatchObject({ status: "done" })
    const first = JSON.stringify(sent(s)[0])
    expect(first).toContain("add the --json flag")
    expect(first).toContain("write the parser")
    for (let i = 0; i < 6; i++) reply(s, { text: "and a bit more ".repeat(1_200) })
  }
})

// ─────────────────────────────────────────────── Whatever the history

/** mulberry32: a failure has to come back with its seed */
function random(seed: number): () => number {
  return () => { let t = (seed += 0x6d2b79f5); t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296 }
}

test("★ no call is ever separated from its result, and no result nobody has read is taken away", async () => {
  for (let seed = 1; seed <= 15; seed++) {
    const rnd = random(seed), pick = <T>(of: readonly T[]): T => of[Math.floor(rnd() * of.length)]!
    const s = session(), r = relief(s, { compact: summarizer(() => rnd() < 0.2 ? "" : `GOAL: seed ${seed}`) })
    const originals = new Map<string, string>(), asked: string[] = []
    const speak = () => { const text = `request ${asked.length} of ${seed}`; asked.push(text); say(s, text) }
    speak()
    for (let step = 0; step < 40; step++) {
      const what = rnd()
      if (what < 0.12) speak()
      else if (what < 0.2) say(s, "<alfa-note>a report</alfa-note>", true)
      else if (what < 0.3) reply(s, { text: "an answer ".repeat(Math.ceil(rnd() * 500)) })
      else {
        reply(s, {
          ...(rnd() < 0.4 ? { thinking: "hm ".repeat(Math.ceil(rnd() * 800)), ...(rnd() < 0.3 ? { signature: "s" } : {}) } : {}),
          ...(rnd() < 0.3 ? { text: "so " } : {}),
          calls: Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => ({
            tool: pick(["read", "bash", "edit", "ask", "skill", "grep", "task"]), input: { filePath: `f${Math.floor(rnd() * 9)}` },
            ...(rnd() < 0.15 ? { error: output(rnd() * 200), metadata: rnd() < 0.5 ? { interrupted: true } : {} } : { output: output(rnd() * 2_500) }),
          })),
        })
      }
      if (rnd() < 0.25) {
        for (const part of tools(s)) if (!originals.has(part.id)) originals.set(part.id, JSON.stringify(part.state))
        const last = s.store.listLive(s.id).at(-1)!
        if (rnd() < 0.3) await r.fold({ sessionID: s.id, trigger: pick(["manual", "auto"]), midTurn: rnd() < 0.5 })
        else await r.relieve(8_000 + Math.floor(rnd() * 40_000), rnd() < 0.2 ? { window: 16_384 } : {})
        const now = s.store.listLive(s.id)
        // The newest message is there, its results too: whole, or cut where they can't all fit
        const still = now.find((entry) => entry.info.id === last.info.id)
        if (!still) throw new Error(`seed ${seed}: the newest message is gone`)
        for (const part of still.parts) if (part.type === "tool" && part.cleared?.text && !part.cleared.text.includes("Cut to fit")) throw new Error(`seed ${seed}: an unread result was removed`)
      } else if (step % 8 < 7) continue
      const messages = sent(s)
      expect({ seed, step, unpaired: findUnpairedToolCalls(messages) }).toEqual({ seed, step, unpaired: [] })
      for (const [at, message] of messages.entries()) if (message.role === "tool" && messages[at - 1]?.role !== "assistant") throw new Error(`seed ${seed}: a result without its call`)
      // What the user asked for last is always there
      expect(JSON.stringify(messages)).toContain(asked.at(-1)!)
      // What the front end draws and what the model gets start at the same place
      expect(toLLMMessages(s.store.listAll(s.id), { model: MODEL })).toEqual(messages)
    }
    for (const part of tools(s)) if (originals.has(part.id)) expect(JSON.stringify(part.state)).toBe(originals.get(part.id)!)
    s.store.close()
    clean = []
  }
}, 30_000)
