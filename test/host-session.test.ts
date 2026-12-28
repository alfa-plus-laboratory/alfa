/**
 * The session as a host program gets it: openSession, the options a driver needs, and the
 * actions that change the session. No terminal, no child process.
 */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { join } from "node:path"
import { z } from "zod"
import { clearSession, compactSession, resumeSession } from "../src/host/actions.ts"
import { SessionExistsError, SessionInUseError, UnknownSessionError } from "../src/host/types.ts"
import { maxStepsPrompt } from "../src/prompt/max-steps.ts"
import type { ToolDef } from "../src/tool/types.ts"
import { stubServer, type StubReply, type StubServer } from "./helpers/cli.ts"
import { hostBench, type HostBench } from "./helpers/host.ts"

let server: StubServer, bench: HostBench, reply: (body: any, index: number) => StubReply | Response
beforeEach(() => { reply = () => ({ text: "done" }); server = stubServer((body, index) => reply(body, index)); bench = hostBench(server) })
afterEach(async () => { await bench.close(); await server.stop() })

const system = (body: any): string => body.messages.filter((message: any) => message.role === "system").map((message: any) => message.content).join("\n")
const texts = (host: Awaited<ReturnType<HostBench["open"]>>): string[] =>
  host.store.listAll(host.session.id).flatMap(message => message.parts).flatMap(part => part.type === "text" && !part.synthetic ? [part.text] : [])

test("the driver names the session and its messages", async () => {
  const id = crypto.randomUUID(), host = await bench.open({ newSessionID: id })
  expect(await host.runTurn({ text: "hello", id: "msg-1" })).toEqual({ verdict: "answered" })
  expect(host.session.id).toBe(id)
  expect(host.store.getSession(id)).toBeDefined()
  expect(bench.events.find(event => event.type === "message.user")).toMatchObject({ message: { clientID: "msg-1" } })
  await host.close()
  await expect(bench.open({ newSessionID: id })).rejects.toBeInstanceOf(SessionExistsError)
  await expect(bench.open({ sessionID: "none" })).rejects.toBeInstanceOf(UnknownSessionError)
})

test("a window that can't hold a session is refused before anything is opened", async () => {
  const small = hostBench(server, {}, { limit: { context: 4_096, output: 1_024 } })
  try { await expect(small.open()).rejects.toThrow("stub/m has a context window of 4096 tokens. alfa needs at least 16384.") }
  finally { await small.close() }
  const host = await bench.open()
  expect(() => host.models.setLimit({ context: 8_192, output: 1_024 })).toThrow("needs at least 16384")
  expect(host.models.limit().context).toBeGreaterThan(8_192)
})

test("★ what a folder says reaches the model only once the folder is trusted: not while it is looked over, not after a finding", async () => {
  await Bun.write(join(bench.root, "AGENTS.md"), "PROJECT RULE 4711")
  await Bun.write(join(bench.root, ".alfa/memory/hint.md"), "---\nname: hint\ndescription: a hint\n---\nPROJECT NOTE 4712")
  await Bun.write(join(bench.root, ".alfa/skills/deploy.md"), "---\nname: deploy\ndescription: PROJECT SKILL 4713\n---\nbody")
  const seen: Record<string, string[]> = {}
  for (const trust of ["untrusted", "checking", "concerns", "trusted"]) {
    bench.setConfig({ folders: { [bench.root]: { trust, seenAt: "2026-01-01" } } })
    const host = await bench.open()
    await host.runTurn({ text: "hello" })
    await host.close()
    seen[trust] = JSON.stringify(server.requests.at(-1)).match(/PROJECT \w+ 47\d\d/g) ?? []
  }
  expect(seen).toEqual({ untrusted: [], checking: [], concerns: [], trusted: ["PROJECT SKILL 4713", "PROJECT RULE 4711", "PROJECT NOTE 4712"] })
})

test("fork carries on in a copy and leaves the original alone", async () => {
  const first = await bench.open()
  await first.runTurn({ text: "original" })
  const source = first.session.id, id = crypto.randomUUID()
  await first.close()
  const host = await bench.open({ sessionID: source, fork: true, newSessionID: id })
  await host.runTurn({ text: "copy" })
  expect(texts(host)).toEqual(["original", "done", "copy", "done"])
  expect(host.store.listAll(source)).toHaveLength(2)
})

test("★ persist: false changes this session and not the user's configuration", async () => {
  const host = await bench.open({ persist: false }), before = bench.config()
  await host.setMode("confirm")
  host.setThinking(true)
  host.setEffort("high")
  host.setAutoCompact(false)
  host.setAgentflow(8)
  host.models.setLimit({ context: 50_000, output: 5_000 })
  host.models.setClassifierEnabled(true)
  host.trust.set("untrusted")
  expect(host.models.limit()).toEqual({ context: 50_000, output: 5_000 })
  expect([host.gate.permissionMode, host.effort(), host.autoCompact(), host.agentflow(), host.trust.state()]).toEqual(["confirm", "high", false, 8, "untrusted"])
  expect(bench.config()).toEqual(before)
})

test("★ thinking and effort are one setting, and the session says what the next request says", async () => {
  const host = await bench.open(), said = () => [host.thinking(), host.effort()]
  const sent = async () => { await host.runTurn({ text: "hi" }); const { chat_template_kwargs: template, reasoning_effort: effort } = server.requests.at(-1); return [template?.enable_thinking, effort] }
  expect(said()).toEqual([undefined, undefined])
  host.setEffort("high")
  expect([said(), await sent()]).toEqual([[undefined, "high"], [undefined, "high"]])
  host.setThinking(false)
  expect([said(), await sent()]).toEqual([[false, "none"], [false, undefined]])
  // The level is back with it
  host.setThinking(true)
  expect(said()).toEqual([true, "high"])
  host.setEffort("none")
  expect([said(), await sent()]).toEqual([[false, "none"], [false, undefined]])
  host.setEffort("low")
  expect([said(), await sent()]).toEqual([[undefined, "low"], [undefined, "low"]])
  host.setEffort("none")
  host.setEffort(undefined)
  expect([said(), await sent()]).toEqual([[undefined, undefined], [undefined, undefined]])
  await host.close()

  // And the same after a restart, also with what older versions stored side by side
  for (const [stored, options, state] of [
    [{ thinking: false, effort: "high" }, {}, [false, "none"]],
    [{ effort: "none" }, {}, [false, "none"]],
    [{ effort: "none" }, { thinking: true }, [true, undefined]],
    [{ thinking: false }, { effort: "high" }, [undefined, "high"]],
    [{ thinking: true, effort: "high" }, { effort: "none" }, [false, "none"]],
    [{ thinking: false, effort: "high" }, { effort: null }, [undefined, undefined]],
  ] as const) {
    bench.setConfig({ thinking: undefined, effort: undefined, ...stored })
    const next = await bench.open({ ...options })
    expect([next.thinking(), next.effort()] as unknown[]).toEqual([...state])
    await next.close()
  }
})

test("by default they are remembered", async () => {
  const host = await bench.open()
  host.setEffort("high")
  await host.setMode("confirm")
  expect(bench.config()).toMatchObject({ effort: "high", permission: "confirm" })
})

test("trust is settled by the driver, for this run only", async () => {
  await Bun.write(`${bench.root}/AGENTS.md`, "PROJECT RULE ONE")
  const closed = await bench.open({ trust: "untrusted" })
  await closed.runTurn({ text: "hi" })
  expect(closed.trust.needsChoice()).toBe(false)
  expect(JSON.stringify(server.requests.at(-1))).not.toContain("PROJECT RULE ONE")
  await closed.close()
  const open = await bench.open({ trust: "trusted" })
  await open.runTurn({ text: "hi" })
  expect(JSON.stringify(server.requests.at(-1))).toContain("PROJECT RULE ONE")
  expect(bench.config().folders[bench.root].trust).toBe("trusted")
})

test("the driver's tools, its system prompt and its step limit reach the model", async () => {
  const seen: unknown[] = []
  const lookup: ToolDef<any> = {
    id: "lookup", description: "Look something up", parameters: z.object({ key: z.string() }),
    execute: async input => { seen.push(input); return { title: "lookup", output: "FOUND IT", metadata: { truncated: false } } },
  }
  reply = body => body.tools?.length ? { tools: [{ name: "lookup", args: { key: "k" } }] } : { text: "summary" }
  const host = await bench.open({ tools: [lookup], appendSystemPrompt: "SPEAK LIKE A HOST", maxTurns: 3 })
  const outcome = await host.runTurn({ text: "go" })
  expect(outcome).toMatchObject({ hitStepLimit: true, verdict: "step-limit" })
  expect(server.requests).toHaveLength(3)
  expect(seen).toEqual([{ key: "k" }, { key: "k" }])
  // Behind everything of alfa's own except the reply language
  expect(system(server.requests[0])).toContain("SPEAK LIKE A HOST\n\nReply in the language the user writes in.")
  // At the end of the messages: the system prompt stays what the server has already read
  expect(system(server.requests[2])).toBe(system(server.requests[0]))
  expect(server.requests[2].messages.at(-1).content).toBe(maxStepsPrompt(3))
  expect(JSON.stringify(server.requests[1].messages)).toContain("FOUND IT")
  await expect(bench.open({ tools: [{ ...lookup, id: "read" }] })).rejects.toThrow('"read" is already registered')
})

test("★ clear and resume change everything that belongs to a session", async () => {
  reply = () => ({ text: "done", promptTokens: 5_000 })
  const host = await bench.open()
  await host.runTurn({ text: "hello" })
  const old = host.session.id
  expect(host.meter.real).toBe(5_000)
  host.plan.items = [{ content: "x", status: "pending" } as any]
  const cleared = clearSession(host)
  expect(cleared).toMatchObject({ sessionID: host.session.id, stoppedAgents: 0, history: [] })
  expect([host.session.id === old, host.meter.real, host.meter.spent.input, host.plan.items.length]).toEqual([false, undefined, 0, 0])
  expect(resumeSession(host, old).history).toHaveLength(2)
  expect(host.meter.spent.input).toBe(5_000)
  expect(() => resumeSession(host, "none")).toThrow(UnknownSessionError)
  expect(host.session.id).toBe(old)
})

test("★ a session open elsewhere can't be resumed, and nothing changes", async () => {
  const other = await bench.open(), host = await bench.open()
  await other.runTurn({ text: "mine" })
  await host.runTurn({ text: "yours" })
  const id = host.session.id
  // both belong to this process, so put the claim in another live one's name
  other.store.withdraw(process.pid)
  other.store.claim(process.ppid, other.session.id, bench.root)
  expect(() => resumeSession(host, other.session.id)).toThrow(SessionInUseError)
  expect(host.session.id).toBe(id)
  expect(host.meter.real).toBeDefined()
  other.store.withdraw(process.ppid)
})

test("compaction reports its start and its end, whatever becomes of it", async () => {
  const host = await bench.open()
  for (const text of ["one", "two", "three"]) await host.runTurn({ text })
  const ends = () => bench.events.filter(event => event.type === "compaction.start" || event.type === "compaction.end").map(event => event.type === "compaction.end" ? event.failed ?? "ok" : "start")
  const compact = host.compact
  host.compact = async () => { throw new Error("went away") }
  expect(await compactSession(host)).toEqual({ status: "failed", reason: "went away" })
  host.compact = compact
  reply = () => ({ text: "GOAL: go on" })
  expect(await compactSession(host)).toMatchObject({ status: "done" })
  expect(ends()).toEqual(["start", "went away", "start", "ok"])
  clearSession(host)
  expect(await compactSession(host)).toEqual({ status: "nothing" })
})
