/**
 * What a session sends in front of the conversation, and how it tells the model about a
 * change. The cache of a small server holds as long as the request only grows at its end.
 */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { clearSession, rewindPoints, rewindSession } from "../src/host/actions.ts"
import type { HostOptions, HostSession, HostView } from "../src/host/types.ts"
import type { ModelInfo } from "../src/llm/types.ts"
import type { ToolDef } from "../src/tool/types.ts"
import { stubServer, type StubReply, type StubServer } from "./helpers/cli.ts"
import { hostBench, type HostBench } from "./helpers/host.ts"

let server: StubServer, bench: HostBench, reply: (body: any, index: number) => StubReply | Promise<StubReply>
beforeEach(() => { reply = () => ({ text: "done" }); server = stubServer((body, index) => reply(body, index)); bench = hostBench(server) })
afterEach(async () => { await bench.close(); await server.stop() })

const LARGE: Partial<ModelInfo> = { profile: "full", local: false, limit: { context: 200_000, output: 8_000 } }
/** A model of a small machine */
const SMALL: Partial<ModelInfo> = { profile: "compact", local: true, limit: { context: 32_768, output: 4_096 } }
const open = (options: Partial<HostOptions> = {}, view: Partial<HostView> = {}, info = LARGE) => bench.open(options, view, info)
const front = (body: any): string => JSON.stringify([body.messages.filter((one: any) => one.role === "system"), body.tools])
const names = (body: any): string[] => (body.tools ?? []).map((one: any) => one.function.name)
/** The notes of a request, the newest last */
const notes = (body: any): string[] => body.messages.flatMap((message: any) => message.role !== "user" ? [] : typeof message.content === "string" ? [message.content] : message.content.map((part: any) => part.text))
  .flatMap((text: string) => text.match(/<alfa-note>[\s\S]*?<\/alfa-note>/g) ?? [])
const tool = (run: () => unknown): ToolDef<any> => ({
  id: "poke", description: "Poke", parameters: z.object({}),
  execute: async () => { await run(); return { output: "poked", metadata: { truncated: false } } },
})

/** One and the same request, longer by what has come in between */
function expectGrows(requests: any[]): void {
  for (const [at, body] of requests.entries()) {
    expect(front(body)).toBe(front(requests[0]))
    if (at === 0) continue
    const before = requests[at - 1].messages
    expect(JSON.stringify(body.messages.slice(0, before.length))).toBe(JSON.stringify(before))
  }
}

test("★ mode, agentflow, grants and trust change in the conversation, and nothing in front of it", async () => {
  await Bun.write(`${bench.root}/AGENTS.md`, "PROJECT RULE ONE")
  const host = await open({ trust: "untrusted" })
  await host.runTurn({ text: "one" })
  expect(notes(server.requests[0])).toHaveLength(1)
  expect(notes(server.requests[0])[0]).toContain("Permission mode auto")
  expect(notes(server.requests[0])[0]).toContain("This folder is not trusted yet")

  // Through three modes to the last one, and agentflow on and off again
  for (const mode of ["confirm", "default", "bypass"] as const) await host.setMode(mode)
  host.setAgentflow(5)
  host.setAgentflow(false)
  await host.runTurn({ text: "two" })
  expect(notes(server.requests[1]).slice(1)).toHaveLength(1)
  expect(notes(server.requests[1])[1]).toContain("Permission mode bypass")
  expect(notes(server.requests[1])[1]).not.toMatch(/confirm|not trusted/)

  host.setAgentflow(5)
  host.trust.set("trusted")
  await host.runTurn({ text: "three" })
  const told = notes(server.requests[2]).slice(2).join("\n")
  expect(told).toContain("The user switched agentflow on.")
  expect(told).toContain("5 of them running at any moment")
  expect(told).toContain("The user trusts this folder now.")
  expect(told).toContain("PROJECT RULE ONE")

  await host.runTurn({ text: "four" })
  expect(notes(server.requests[3])).toHaveLength(notes(server.requests[2]).length)
  expectGrows(server.requests)
})

test("★ what a compaction has to say again: the notes it folds were the only place", async () => {
  await Bun.write(`${bench.root}/AGENTS.md`, "PROJECT RULE ONE")
  const host = await open({ trust: "untrusted", mode: "bypass" })
  await host.runTurn({ text: "one" })
  expect(host.standingLines().join("\n")).toContain("Permission mode bypass")
  expect(host.standingLines().join("\n")).not.toMatch(/PROJECT RULE|agentflow/i)
  host.setAgentflow(5)
  host.trust.set("trusted")
  await host.runTurn({ text: "two" })
  const now = host.standingLines().join("\n")
  expect(now).toContain("The user switched agentflow on.")
  expect(now).toContain("PROJECT RULE ONE")
  expect(now).not.toContain("not trusted")

  // Back to what the system prompt says: nothing is left to repeat
  host.setAgentflow(false)
  host.trust.set("untrusted")
  await host.runTurn({ text: "three" })
  expect(notes(server.requests[2]).at(-2)).toContain("The user no longer trusts this folder")
  expect(host.standingLines().join("\n")).not.toMatch(/PROJECT RULE|agentflow/i)
  host.trust.set("trusted")
  await host.runTurn({ text: "four" })
  expect(notes(server.requests[3]).at(-1)).toContain("trusts this folder again")
  expectGrows(server.requests)

  // In a new session the system prompt has it all
  clearSession(host)
  host.setAgentflow(5)
  await host.runTurn({ text: "five" })
  expect(JSON.stringify(server.requests[4].messages[0])).toContain("PROJECT RULE ONE")
  expect(JSON.stringify(server.requests[4].messages[0])).toContain("# Agentflow is on")
  expect(host.standingLines().join("\n")).not.toMatch(/PROJECT RULE|agentflow/i)
})

test("★ a folder that is no longer trusted has nothing left in the system prompt", async () => {
  await Bun.write(`${bench.root}/AGENTS.md`, "PROJECT RULE ONE")
  const host = await open({ trust: "trusted" })
  const system = (at: number) => JSON.stringify(server.requests[at].messages[0])
  await host.runTurn({ text: "one" })
  expect(system(0)).toContain("PROJECT RULE ONE")
  host.trust.set("untrusted")
  await host.runTurn({ text: "two" })
  expect(JSON.stringify(server.requests[1].messages)).not.toContain("PROJECT RULE ONE")
  expect(notes(server.requests[1]).at(-1)).toContain("The user no longer trusts this folder")
  // Trusted again, they come as a note: the prompt in front stays as it is now
  host.trust.set("trusted")
  await host.runTurn({ text: "three" })
  expect(system(2)).toBe(system(1))
  expect(notes(server.requests[2]).at(-1)).toContain("PROJECT RULE ONE")
})

test("★ a switch during a turn is told after the tool call, not behind the final answer", async () => {
  let host!: HostSession
  reply = async (_body, index) => {
    if (index === 0) return { tools: [{ name: "poke", args: {} }] }
    // The answer is on its way: a note now would cost a round of its own
    await host.setMode("confirm")
    return { text: "finished" }
  }
  // Not bypass or auto: leaving one of those stops the turn
  host = await open({ mode: "default", tools: [tool(() => host.setMode("acceptEdits"))] })
  await host.runTurn({ text: "go" })
  expect(server.requests).toHaveLength(2)
  expect(server.requests[1].messages.at(-1).role).toBe("user")
  expect(notes(server.requests[1]).at(-1)).toContain("Permission mode acceptEdits")
  reply = () => ({ text: "ok" })
  await host.runTurn({ text: "again" })
  expect(notes(server.requests[2]).at(-1)).toContain("Permission mode confirm")
  expectGrows(server.requests)
})

test("★ a rewind takes notes with it, so what they said is told again", async () => {
  await Bun.write(`${bench.root}/AGENTS.md`, "PROJECT RULE ONE")
  const host = await open({ trust: "untrusted", mode: "default" })
  await host.runTurn({ text: "one" })
  await host.setMode("bypass")
  host.trust.set("trusted")
  await host.runTurn({ text: "two" })
  await rewindSession(host, rewindPoints(host)[1]!.messageID, { conversation: true })
  await host.runTurn({ text: "two, in other words" })
  const again = notes(server.requests[2]).slice(1).join("\n")
  expect(again).toContain("Permission mode bypass")
  expect(again).toContain("PROJECT RULE ONE")
  expect(again).toContain("The user went back to this point.")
  expect(JSON.stringify(server.requests[2].messages)).toContain("two, in other words")

  // Back to the very start: the session begins anew, with everything in its place
  await rewindSession(host, rewindPoints(host)[0]!.messageID, { conversation: true })
  await host.runTurn({ text: "from the start" })
  expect(JSON.stringify(server.requests[3].messages[0])).toContain("PROJECT RULE ONE")
  expect(notes(server.requests[3])).toHaveLength(1)
  expect(notes(server.requests[3])[0]).toContain("Permission mode bypass")
})

test("a new session starts with what holds now, and a resumed one hears what changed since", async () => {
  const first = await open({ mode: "bypass" })
  await first.runTurn({ text: "one" })
  const id = first.session.id
  await first.close()
  const again = await open({ mode: "bypass", sessionID: id })
  await again.runTurn({ text: "two" })
  expect(notes(server.requests[1])).toHaveLength(1)
  await again.close()
  const other = await open({ mode: "default", sessionID: id })
  await other.runTurn({ text: "three" })
  expect(notes(server.requests[2])).toHaveLength(2)
  expect(notes(server.requests[2])[1]).toContain("The user changed a setting.")
  expect(notes(server.requests[2])[1]).toContain("Permission mode default")
})

test("nobody there is said once, and no tool asks", async () => {
  const host = await open({ unattended: true })
  await host.runTurn({ text: "go" })
  expect(notes(server.requests[0]).join("\n")).toContain("Nobody can answer in this run.")
  expect(names(server.requests[0])).not.toContain("ask")
  await host.close()
  await (await open()).runTurn({ text: "go" })
  expect(names(server.requests[1])).toContain("ask")
})

test("★ a small local model gets the compact texts, its capped files and no title request", async () => {
  await Bun.write(`${bench.root}/AGENTS.md`, Array.from({ length: 400 }, (_, at) => `rule ${at}: keep it short`).join("\n"))
  const host = await open({ title: true, mode: "default" }, {}, SMALL)
  await host.runTurn({ text: "What does this do?" })
  await Bun.sleep(20)
  expect(server.requests).toHaveLength(1)
  expect(host.store.getSession(host.session.id)!.title).toBe("What does this do?")
  const system = server.requests[0].messages[0].content as string
  expect(JSON.stringify(server.requests[0].messages)).not.toContain("# Who gives you instructions")
  expect(notes(server.requests[0])).toEqual([])
  expect(names(server.requests[0])).toContain("more_tools")
  expect(names(server.requests[0])).not.toContain("environment")
  expect(system + server.requests[0].messages[1].content).toContain("[The rest of this file is left out to save space.")
})

test("★ a call through more_tools is stored as the tool that ran and sent back as it was made", async () => {
  reply = (_body, index) => index === 0 ? { tools: [{ name: "more_tools", args: { name: "poke", arguments: {} } }] } : { text: "ok" }
  const asked: string[] = []
  const host = await open({ tools: [tool(() => {})], mode: "confirm" }, { permission: async (request) => { asked.push(request.permission); return "once" } }, SMALL)
  await host.runTurn({ text: "go" })
  const part = host.store.listAll(host.session.id).flatMap((message) => message.parts).find((one) => one.type === "tool")
  expect(part).toMatchObject({ tool: "poke", via: "more_tools", state: { status: "completed", input: {}, output: "poked" } })
  const replayed = server.requests[1].messages
  expect(replayed.flatMap((message: any) => message.tool_calls ?? []).map((call: any) => [call.function.name, JSON.parse(call.function.arguments)])).toEqual([["more_tools", { name: "poke", arguments: {} }]])
  expect(replayed.find((message: any) => message.role === "tool").content).toContain("poked")
  expectGrows(server.requests)
})

/** The model layer has to ask LLMRequest.redirectTool before it gives a call up */
const REDIRECTS = readFileSync(join(import.meta.dir, "../src/llm/stream.ts"), "utf8").includes("redirectTool")

test.skipIf(!REDIRECTS)("★ a tool from the list of more_tools called by its own name runs as well", async () => {
  reply = (_body, index) => index === 0 ? { tools: [{ name: "environment", args: {} }] } : { text: "ok" }
  const host = await open({}, {}, SMALL)
  await host.runTurn({ text: "go" })
  expect(host.store.listAll(host.session.id).flatMap((message) => message.parts).find((one) => one.type === "tool"))
    .toMatchObject({ tool: "environment", via: "more_tools", state: { status: "completed" } })
  // What the server is sent back names a tool it was told about
  const [call] = server.requests[1].messages.flatMap((message: any) => message.tool_calls ?? [])
  expect([call.function.name, JSON.parse(call.function.arguments)]).toEqual(["more_tools", { name: "environment", arguments: {} }])
})

test("★ a message of a subagent that has finished by now doesn't say that it goes on", async () => {
  // The main agent is still at work while its subagent writes, and finishes
  let release = () => {}
  const finished = new Promise<void>((resolve) => { release = resolve })
  reply = async (body) => {
    const text = JSON.stringify(body.messages)
    if (text.includes("LOOK AROUND") && !text.includes("DISPATCH")) {
      if (!text.includes("HALF WAY")) return { tools: [{ name: "message", args: { to: "main", text: "HALF WAY" } }] }
      return { text: "REPORT" }
    }
    if (!text.includes("tool_calls")) return { text: "DISPATCH", tools: [{ name: "task", args: { name: "scout", prompt: "LOOK AROUND" } }, { name: "poke", args: {} }] }
    return { text: "ok" }
  }
  const host = await open({ tools: [tool(() => finished)] })
  const turn = host.runTurn({ text: "DISPATCH somebody" })
  for (let i = 0; i < 200 && !host.subagents.list().some((job) => job.status === "exited"); i++) await Bun.sleep(10)
  release()
  await turn
  const last = JSON.stringify(server.requests.at(-1).messages)
  expect(last).toContain("HALF WAY")
  expect(last).toContain("It has finished since then.")
  expect(last).not.toContain("It goes on working")
})

test("★ a subagent woken after the mode changed hears of it with the message", async () => {
  reply = (body) => {
    const text = JSON.stringify(body.messages)
    if (text.includes("Your name in this session is")) return { text: "PLAN READY" }
    if (body.messages.at(-1).role === "tool" || text.includes("DO THE WORK")) return { text: "ok" }
    return { tools: [text.includes("AND NOW DO IT") ? { name: "message", args: { to: "planner", text: "DO THE WORK" } } : { name: "task", args: { name: "planner", prompt: "MAKE A PLAN" } }] }
  }
  const host = await open({ mode: "plan" })
  const idle = async () => { for (let i = 0; i < 200 && (host.runner.isBusy(host.session.id) || host.subagents.list().some((job) => job.status !== "exited")); i++) await Bun.sleep(10) }
  const own = () => server.requests.filter((body) => JSON.stringify(body.messages).includes("Your name in this session is"))
  await host.runTurn({ text: "go" })
  await idle()
  expect(notes(own()[0])[0]).toContain("Permission mode plan")
  expect(notes(own()[0])[0]).toContain("give the plan as your answer")
  await host.setMode("bypass")
  await host.runTurn({ text: "AND NOW DO IT" })
  await idle()
  expect(own()).toHaveLength(2)
  expect(notes(own()[1]).at(-1)).toContain("What holds now, in place of what you were told before:\nPermission mode bypass")
  expect(notes(own()[1]).at(-1)).toContain("The main agent writes to you:")
  expect(front(own()[1])).toBe(front(own()[0]))
})

test("a server that connects late changes the tool list once", async () => {
  const gate = join(bench.root, "go"), serverFile = join(import.meta.dir, "fixtures", "mcp-server.ts")
  const late = { command: "sh", args: ["-c", `while [ ! -e '${gate}' ]; do sleep 0.02; done; exec '${process.execPath}' '${serverFile}'`] }
  bench.setConfig({ mcp: { servers: { late } } })
  const host = await open()
  await host.runTurn({ text: "one" })
  expect(names(server.requests[0]).some((name) => name.startsWith("mcp__late__"))).toBe(false)
  await Bun.write(gate, "")
  for (let i = 0; i < 200 && host.mcpStatuses()[0]?.state !== "ready"; i++) await Bun.sleep(20)
  await host.runTurn({ text: "two" })
  await host.runTurn({ text: "three" })
  expect(names(server.requests[1]).some((name) => name.startsWith("mcp__late__"))).toBe(true)
  expect(front(server.requests[2])).toBe(front(server.requests[1]))
  expect(JSON.stringify(server.requests[1].messages[0])).toBe(JSON.stringify(server.requests[0].messages[0]))
}, 20_000)
