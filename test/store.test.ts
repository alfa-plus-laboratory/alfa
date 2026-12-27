/**
 * What the store promises the loop and a host: the live end of a history says the same as
 * all of it, a copy says the same as the original, one session has one writer, and nobody
 * else on the machine can read any of it.
 */
import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Emitter, type UIEvent } from "../src/agent/events.ts"
import { isSettled, Loop } from "../src/agent/loop.ts"
import { applyCompaction } from "../src/agent/compact.ts"
import { Processor } from "../src/agent/processor.ts"
import { toLLMMessages } from "../src/agent/to-model-messages.ts"
import { appendUserMessage } from "../src/agent/user-message.ts"
import type { LLMEvent } from "../src/llm/types.ts"
import type { AssistantMessage, Part } from "../src/session/schema.ts"
import { Store } from "../src/session/store.ts"
import { stubServer, workspace } from "./helpers/cli.ts"

const INFO = { ref: { providerID: "p", modelID: "m" }, limit: { context: 200_000, output: 32_000 }, supportsThinking: false, promptTemplate: "default" as const, cacheInInput: false }
const MODEL = INFO.ref

/** Messages 10 ms apart, whatever the clock does: a compaction point lands 1 ms behind one */
function session(store = new Store(":memory:"), id = "s1") {
  store.createSession(id, "/repo")
  let at = 1_000, count = 0
  const part = (messageID: string, fields: object) => store.upsertPart({ id: `prt_${String(++count).padStart(4, "0")}`, sessionID: id, messageID, timeCreated: at, ...fields } as Part)
  const user = (text: string, synthetic = false) => {
    const messageID = `msg_${String(at += 10)}`
    store.upsertMessage({ id: messageID, sessionID: id, role: "user", timeCreated: at })
    part(messageID, { type: "text", text, ...(synthetic ? { synthetic: true } : {}) })
    return messageID
  }
  const assistant = (parentID: string, fields: { text?: string; edit?: string }) => {
    const messageID = `msg_${String(at += 10)}`
    store.upsertMessage({ id: messageID, sessionID: id, role: "assistant", parentID, ...MODEL, cost: 0, timeCreated: at, timeCompleted: at, finish: "stop" })
    if (fields.edit) part(messageID, { type: "tool", callID: `c${count}`, tool: "edit", state: { status: "completed", input: { filePath: fields.edit }, output: "ok", metadata: { filePath: fields.edit }, time: { start: at, end: at } } })
    if (fields.text) part(messageID, { type: "text", text: fields.text })
    return messageID
  }
  return { store, id, user, assistant }
}

describe("listLive", () => {
  const same = (store: Store, id: string) => {
    expect(toLLMMessages(store.listLive(id), { model: MODEL })).toEqual(toLLMMessages(store.listAll(id), { model: MODEL }))
    expect(isSettled(store.listLive(id))).toBe(isSettled(store.listAll(id)))
  }

  test("says what the whole history says: no compaction, one with a verbatim tail, a second one", () => {
    const s = session()
    const first = s.user("first"); s.assistant(first, { text: "one" })
    same(s.store, s.id)
    const second = s.user("second"); s.assistant(second, { text: "two" })
    applyCompaction(s.store, s.id, "SUMMARY 1", { folded: 2, tokensBefore: 1, keptFrom: second }, { after: s.store.listAll(s.id).at(-1)! })
    same(s.store, s.id)
    expect(s.store.listLive(s.id)).toHaveLength(3)
    const third = s.user("third"); s.assistant(third, { text: "three" })
    applyCompaction(s.store, s.id, "SUMMARY 2", { folded: 5, tokensBefore: 1 }, { after: s.store.listAll(s.id).at(-1)! })
    same(s.store, s.id)
    expect(JSON.stringify(s.store.listLive(s.id))).not.toContain("SUMMARY 1")
  })

  // ★ A report is a user message too. Read back only to that one, the check before "done"
  //   saw none of the files the same turn had edited earlier
  test("★ a mid-turn compaction behind a subagent's report keeps the whole turn's edits in reach", async () => {
    const s = session()
    const old = s.user("an earlier turn"); s.assistant(old, { edit: "/repo/earlier.ts", text: "done" })
    const typed = s.user("refactor it"); s.assistant(typed, { edit: "/repo/before.ts" })
    const report = s.user("report from a subagent", true); s.assistant(report, { edit: "/repo/after.ts" })
    const history = s.store.listAll(s.id)
    applyCompaction(s.store, s.id, "SUMMARY", { folded: history.length, tokensBefore: 1 }, { after: history.at(-1)!, rendered: "SUMMARY, go on" })
    same(s.store, s.id)

    let touched: string[] = []
    const loop = new Loop({
      store: s.store, emitter: new Emitter<UIEvent>(), tools: () => [], system: () => [], makeToolContext: () => { throw new Error("no tools here") },
      verify: async (input) => { touched = input.touched; return undefined },
      stream: () => ({ info: INFO, events: (async function* (): AsyncGenerator<LLMEvent> {
        yield { type: "text-start", id: "t" }; yield { type: "text-delta", id: "t", text: "done" }; yield { type: "text-end", id: "t" }
        yield { type: "step-finish", finishReason: "stop", tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }
      })() }),
    })
    await loop.run({ sessionID: s.id, model: MODEL, abortSignal: new AbortController().signal })
    expect(touched.toSorted()).toEqual(["/repo/after.ts", "/repo/before.ts"])
  })

  test("★ a message that is only an image is one the user sent, too", () => {
    const s = session()
    s.assistant(s.user("before"), { text: "one" })
    const image = "msg_1025"
    s.store.upsertMessage({ id: image, sessionID: s.id, role: "user", timeCreated: 1_025 })
    s.store.upsertPart({ id: "prt_image", sessionID: s.id, messageID: image, timeCreated: 1_025, type: "file", mediaType: "image/png", url: "data:image/png;base64,AA==" } as Part)
    s.assistant(s.user("a report", true), { text: "seen" })
    applyCompaction(s.store, s.id, "SUMMARY", { folded: 5, tokensBefore: 1 }, { after: s.store.listAll(s.id).at(-1)! })
    // Read back to "before", the turn would have had the edits of the one before it
    expect(s.store.listLive(s.id)[0]!.info.id).toBe(image)
    same(s.store, s.id)
  })
})

test("★ a compaction is in the store whole or not at all", () => {
  const s = session()
  s.assistant(s.user("first"), { text: "one" })
  const before = s.store.listAll(s.id)
  const write = s.store.upsertPart.bind(s.store)
  s.store.upsertPart = () => { throw new Error("killed here") }
  expect(() => applyCompaction(s.store, s.id, "SUMMARY", { folded: 2, tokensBefore: 1 })).toThrow("killed here")
  s.store.upsertPart = write
  // The message without its part read as one that waits for an answer
  expect(s.store.listAll(s.id)).toEqual(before)
  expect(isSettled(s.store.listLive(s.id))).toBe(true)
  s.store.close()
})

describe("fork and truncate", () => {
  const compacted = () => {
    const s = session()
    const first = s.user("first"); s.assistant(first, { edit: "/repo/a.ts", text: "one" })
    const second = s.user("second"); s.assistant(second, { text: "two" })
    applyCompaction(s.store, s.id, "SUMMARY", { folded: 2, tokensBefore: 1, keptFrom: second }, { after: s.store.listAll(s.id).at(-1)! })
    const third = s.user("third"); s.assistant(third, { text: "three" })
    return { ...s, first, second, third }
  }

  test("★ a fork sends the model the same history, and shares no id with it", () => {
    const s = compacted()
    s.store.claimTitle(s.id, "a title")
    expect(s.store.fork(s.id, "copy")).toBe(7)
    expect(toLLMMessages(s.store.listAll("copy"), { model: MODEL })).toEqual(toLLMMessages(s.store.listAll(s.id), { model: MODEL }))
    expect(isSettled(s.store.listAll("copy"))).toBe(true)
    const ids = (id: string) => s.store.listAll(id).flatMap(entry => [entry.info.id, ...entry.parts.map(part => part.id)])
    expect(ids("copy").filter(id => ids(s.id).includes(id))).toEqual([])
    expect(s.store.getSession("copy")).toMatchObject({ title: "a title", directory: "/repo", messages: 7 })
    expect(() => s.store.fork(s.id, "copy")).toThrow("already exists")
  })

  test("a fork before a message ends right before it", () => {
    const s = compacted()
    s.store.fork(s.id, "copy", { before: s.second })
    expect(s.store.listAll("copy").map(entry => entry.info.role)).toEqual(["user", "assistant"])
    expect(() => s.store.fork(s.id, "other", { before: "msg_none" })).toThrow("No message")
    // nothing half-made is left behind
    expect(s.store.getSession("other")).toBeUndefined()
  })

  test("★ truncating past a compaction point makes what it folded live again", () => {
    const s = compacted()
    expect(s.store.truncate(s.id, s.second)).toBe(5)
    const sent = JSON.stringify(toLLMMessages(s.store.listAll(s.id)))
    expect(sent).toContain("first")
    expect(sent).not.toContain("SUMMARY")
    expect(s.store.listAll(s.id)).toHaveLength(2)
  })
})

test("★ a user message is announced with its stored parts, and keeps the sender's id beside ours", async () => {
  const store = new Store(":memory:"), seen: UIEvent[] = [], emitter = new Emitter<UIEvent>()
  emitter.on(event => seen.push(event))
  store.createSession("s1", "/repo")
  const loop = new Loop({
    store, emitter, tools: () => [], system: () => [], makeToolContext: () => { throw new Error("no tools here") },
    gitContext: () => "REPO", memory: () => ({ text: "NOTES", notes: 1 }),
    stream: () => ({ info: INFO, events: (async function* (): AsyncGenerator<LLMEvent> { yield { type: "step-finish", finishReason: "stop", tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } } })() }),
  })
  await loop.run({ sessionID: "s1", model: MODEL, text: "hello", clientID: "driver-1", abortSignal: new AbortController().signal })
  appendUserMessage(store, { sessionID: "s1", text: "a report", synthetic: true }, emitter)
  const announced = seen.flatMap(event => event.type === "message.user" ? [event] : []), stored = store.listAll("s1").filter(entry => entry.info.role === "user")
  expect(announced.map(event => ({ info: event.message, parts: event.parts }))).toEqual(stored as never)
  expect(announced[0]!.message.clientID).toBe("driver-1")
  expect(announced[0]!.message.id).not.toBe("driver-1")
  expect(announced[0]!.parts.map(part => part.type === "text" || part.type === "memory" ? part.text : "")).toEqual(["REPO", "NOTES", "hello"])
})

test("a long reply isn't rewritten on every delta, and nothing of it is missing at the end", async () => {
  const store = new Store(":memory:"), s = session(store)
  const parentID = s.user("write"), message: AssistantMessage = { id: "msg_9999", sessionID: s.id, role: "assistant", parentID, ...MODEL, cost: 0, timeCreated: 9_999 }
  store.upsertMessage(message)
  let writes = 0
  const upsert = store.upsertPart.bind(store)
  store.upsertPart = part => { writes++; upsert(part) }
  const processor = new Processor(store, new Emitter<UIEvent>(), message, INFO)
  await processor.run((async function* (): AsyncGenerator<LLMEvent> {
    yield { type: "text-start", id: "t" }
    for (let i = 0; i < 2_000; i++) yield { type: "text-delta", id: "t", text: "word " }
  })())
  expect(writes).toBeLessThan(50)
  processor.cleanup("done")
  const text = store.listParts(message.id).find(part => part.type === "text")!
  expect(text.type === "text" && text.text).toBe("word ".repeat(2_000))
})

describe("one writer per session", () => {
  test("★ a session another live process has open can't be taken; a dead one's can", () => {
    const store = new Store(":memory:"), alive = (pid: number) => pid === 1
    expect(store.claim(1, "s1", "/repo", { alive })).toBeUndefined()
    expect(store.claim(2, "s1", "/repo", { alive })).toMatchObject({ pid: 1, sessionID: "s1" })
    // the refused process still holds nothing
    expect(store.peers().map(peer => peer.pid)).toEqual([1])
    expect(store.claim(1, "s2", "/repo", { alive })).toBeUndefined()
    expect(store.claim(3, "s1", "/repo", { alive })).toBeUndefined()
    expect(store.claim(4, "s1", "/repo", { alive })).toBeUndefined()
  })

  test("a run nobody can write to still holds its session, but isn't listed", () => {
    const store = new Store(":memory:"), alive = () => true
    store.claim(1, "s1", "/repo", { alive, reachable: false })
    expect(store.peers()).toEqual([])
    expect(store.claim(2, "s1", "/repo", { alive })?.pid).toBe(1)
  })
})

describe("on disk", () => {
  let dir: string, before: string | undefined
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "alfa-store-")); before = process.env["XDG_DATA_HOME"]; process.env["XDG_DATA_HOME"] = dir })
  afterEach(() => { if (before === undefined) delete process.env["XDG_DATA_HOME"]; else process.env["XDG_DATA_HOME"] = before; rmSync(dir, { recursive: true, force: true }) })
  const bits = (path: string) => statSync(path).mode & 0o777

  test.skipIf(process.platform === "win32")("★ transcripts are for their owner only, in an install from before too", () => {
    const data = join(dir, "alfa"), file = join(data, "sessions.db")
    const fresh = new Store()
    fresh.createSession("s1", "/repo")
    expect([bits(data), bits(file), bits(`${file}-wal`)]).toEqual([0o700, 0o600, 0o600])
    fresh.close()
    chmodSync(data, 0o755); chmodSync(file, 0o644)
    new Store().close()
    expect([bits(data), bits(file)]).toEqual([0o700, 0o600])
  })

  test("a database from before `reachable` gets the column", () => {
    mkdirSync(join(dir, "alfa"))
    const old = new Database(join(dir, "alfa", "sessions.db"))
    old.exec("CREATE TABLE presence (pid INTEGER PRIMARY KEY, session_id TEXT NOT NULL, directory TEXT NOT NULL, time_seen INTEGER NOT NULL) STRICT")
    old.close()
    const store = new Store()
    store.announce(1, "s1", "/repo")
    expect(store.peers()).toHaveLength(1)
    store.close()
  })
})

test("★ through the CLI: no row before the first message, and --continue refuses a session that is open", async () => {
  const server = stubServer(() => ({ text: "hi" })), space = workspace(server, { classifier: { enabled: false } })
  try {
    expect((await space.run([], { stdin: "/exit\n" })).exit).toBe(0)
    const store = new Store(space.database), db = new Database(space.database)
    expect(db.query("SELECT COUNT(*) AS n FROM session").get()).toEqual({ n: 0 })
    expect((await space.run(["-p", "hello"])).exit).toBe(0)
    const info = store.latestSession(space.root)!
    expect(info.messages).toBe(2)

    // this test process is alive, so it can stand in for the other alfa
    store.claim(process.pid, info.id, space.root)
    const held = await space.run(["--continue", "-p", "again"])
    expect(held.exit).toBe(1)
    expect(held.stderr).toContain(`process ${process.pid}`)
    expect(store.getSession(info.id)!.messages).toBe(2)
    store.withdraw(process.pid)
    expect((await space.run(["--continue", "-p", "again"])).exit).toBe(0)
    expect(store.getSession(info.id)!.messages).toBe(4)
    db.close(); store.close()
  } finally { await server.stop(); space.remove() }
}, 30_000)
