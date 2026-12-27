/**
 * One request that needs several times the window, from every way into alfa.
 *
 * Making room is a few lines in several files, and every way it went wrong was silent: the
 * turn simply ran into the window, in `-p`, in a subagent, in the middle of a turn. So the
 * check is the outcome: a stub endpoint that refuses a prompt over its window and a call
 * without its result, like llama.cpp and vLLM do, and a turn that reads fourteen files.
 */
import { afterEach, expect, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Store } from "../src/session/store.ts"
import { stubServer, workspace, type StubReply, type StubServer, type Workspace } from "./helpers/cli.ts"
import { hostBench } from "./helpers/host.ts"

const ASK = "Read every file, one after the other."
const DONE = "ALL FILES READ"
const SEND = "Send a scout."

interface Run {
  server: StubServer
  overflows: number
  /** Calls without a result, or results without a call */
  unpaired: number
  summaries: number
  /** Requests of the agent that reads */
  prompts: any[][]
  /** What it was charged for each */
  sizes: number[]
}

const size = (body: unknown): number => Math.ceil(JSON.stringify(body).length / 3.4)

function pairs(messages: any[]): boolean {
  let open = new Set<string>()
  for (const message of messages) {
    if (message.role === "tool") { if (!open.delete(message.tool_call_id)) return false; continue }
    if (open.size > 0) return false
    open = new Set((message.tool_calls ?? []).map((call: any) => call.id))
  }
  return open.size === 0
}

/** A model that reads `files` files, one per request, in a window of `context` tokens */
function reader(options: { context: number; files?: number; usage?: boolean; summary?: (index: number) => StubReply | Response; delegate?: boolean }): Run {
  const files = options.files ?? 14
  let next = 0, sent = false
  const run: Run = { server: undefined as never, overflows: 0, unpaired: 0, summaries: 0, prompts: [], sizes: [] }
  run.server = stubServer((body) => {
    const tokens = size(body)
    if (tokens > options.context) {
      run.overflows++
      return Response.json({ error: { message: `This model's maximum context length is ${options.context} tokens. However, you requested ${tokens} tokens.`, code: "context_length_exceeded" } }, { status: 400 })
    }
    if (!pairs(body.messages)) {
      run.unpaired++
      return Response.json({ error: { message: "tool_call without a result" } }, { status: 400 })
    }
    const promptTokens = options.usage === false ? null : tokens
    if (JSON.stringify(body.messages).includes("You write handoff notes")) {
      const answer = options.summary?.(run.summaries++) ?? (run.summaries++, { text: "GOAL: read the files\nNEXT: read the next one" })
      return answer instanceof Response ? answer : { promptTokens, ...answer }
    }
    // The session's title
    if (!body.tools?.length) return { text: "Reading files", promptTokens }
    if (options.delegate && JSON.stringify(body.messages).includes(SEND)) {
      if (sent) return { text: next >= files ? "THE SCOUT IS BACK" : "waiting for the scout", promptTokens }
      sent = true
      const args = { name: "scout", prompt: ASK }
      return { tools: [body.tools.some((tool: any) => tool.function.name === "task") ? { name: "task", args } : { name: "more_tools", args: { name: "task", arguments: args } }], promptTokens }
    }
    run.prompts.push(body.messages)
    run.sizes.push(tokens)
    return next < files ? { tools: [{ name: "read", args: { filePath: `f${next++}.txt` } }], promptTokens } : { text: DONE, promptTokens }
  })
  return run
}

/** About `tokens` tokens each as `read` returns them */
function write(root: string, files: number, tokens: number): void {
  for (let i = 0; i < files; i++) writeFileSync(join(root, `f${i}.txt`), `file ${i} `.padEnd(60, "x").concat("\n").repeat(Math.ceil((tokens * 3.4) / 66)))
}

/** The profile such a window gets by itself */
const limit = (context: number, output = 8_192, profile = context < 40_000 ? "compact" : "full") => ({ limit: { context, output }, profile })
let clean: Array<() => unknown> = []
afterEach(async () => { for (const each of clean.reverse()) await each(); clean = [] })

function cli(run: Run, context: number, tokens: number, files = 14, output?: number, profile?: string): Workspace {
  const space = workspace(run.server, { classifier: { enabled: false } }, limit(context, output, profile))
  clean.push(() => space.remove(), () => run.server.stop())
  write(space.root, files, tokens)
  return space
}

/** Whatever was taken out of the context, the model still knows what it was asked for, and goes on */
function finished(run: Run, output: string, files = 14): void {
  expect({ overflows: run.overflows, unpaired: run.unpaired }).toEqual({ overflows: 0, unpaired: 0 })
  expect(output).toContain(DONE)
  expect(run.prompts.length).toBe(files + 1)
  for (const messages of run.prompts) expect(JSON.stringify(messages)).toContain(ASK)
  // The result it hasn't seen yet is always there, whole
  for (const messages of run.prompts.slice(1)) {
    const last = messages.findLast((message: any) => message.role === "tool")
    expect(last.content.length).toBeGreaterThan(5_000)
  }
}

// With the long texts the instructions alone take half of it, and only a summary makes room
test.each(["compact", "full"])("★ -p finishes fourteen files in a 32k window, with the %s texts", async (profile) => {
  const run = reader({ context: 32_768 }), space = cli(run, 32_768, 2_800, 14, 8_192, profile)
  const { exit, stdout } = await space.run(["-p", ASK], { timeoutMs: 25_000 })
  finished(run, stdout)
  expect(exit).toBe(0)
  expect(run.summaries > 0).toBe(profile === "full")
}, 30_000)

test("★ piped input does", async () => {
  const run = reader({ context: 32_768 }), space = cli(run, 32_768, 2_800)
  finished(run, (await space.run([], { stdin: `${ASK}\n`, timeoutMs: 25_000 })).stdout)
}, 30_000)

test("★ the terminal does", async () => {
  const run = reader({ context: 32_768 }), space = cli(run, 32_768, 2_800)
  let screen = ""
  const terminal = new (Bun as any).Terminal({ cols: 120, rows: 40, data: (_: unknown, bytes: Uint8Array) => { screen += new TextDecoder().decode(bytes) } })
  const child = space.terminal(terminal)
  try {
    const seen = async (what: () => boolean): Promise<boolean> => { for (let i = 0; i < 500 && !what(); i++) await Bun.sleep(40); return what() }
    // Typed before the input box is there, the line is lost
    await seen(() => screen.includes("stub/m"))
    await Bun.sleep(300)
    terminal.write(ASK)
    await Bun.sleep(100)
    terminal.write("\r")
    await seen(() => screen.includes(DONE))
  } finally { child.kill(); await child.exited; terminal.close() }
  finished(run, screen)
}, 30_000)

test("★ a session driven by a host program does", async () => {
  const run = reader({ context: 32_768 }), bench = hostBench(run.server, {}, limit(32_768))
  clean.push(() => run.server.stop(), () => bench.close())
  write(bench.root, 14, 2_800)
  const host = await bench.open()
  expect(await host.runTurn({ text: ASK })).toEqual({ verdict: "answered" })
  finished(run, JSON.stringify(host.store.listAll(host.session.id).at(-1)))
  // Nothing is lost: every result can still be read back whole
  const results = host.store.listAll(host.session.id).flatMap((entry) => entry.parts).filter((part) => part.type === "tool")
  expect(results).toHaveLength(14)
  for (const part of results) expect(part.state.status === "completed" && part.state.output.length > 5_000).toBe(true)
}, 30_000)

test("★ a subagent does", async () => {
  const run = reader({ context: 32_768, delegate: true }), space = cli(run, 32_768, 2_800)
  const { stdout, exit } = await space.run(["-p", SEND], { timeoutMs: 25_000 })
  finished(run, DONE)
  expect(stdout).toContain("THE SCOUT IS BACK")
  expect(exit).toBe(0)
  // its report reached the main agent
  expect(JSON.stringify(run.server.requests.at(-1).messages)).toContain(DONE)
}, 30_000)

test("old results go first; a summary is written only when that isn't enough", async () => {
  const roomy = reader({ context: 65_536 }), space = cli(roomy, 65_536, 4_000)
  finished(roomy, (await space.run(["-p", ASK], { timeoutMs: 25_000 })).stdout)
  expect(roomy.summaries).toBe(0)
  const last = JSON.stringify(roomy.prompts.at(-1))
  expect(last).toContain("[Removed to save space. Call it again if you need it.]")
  // Not a little at every step: each time costs the server its cache of the prompt
  const shrank = roomy.sizes.filter((tokens, index) => index > 0 && tokens < roomy.sizes[index - 1]!).length
  expect(shrank).toBeLessThanOrEqual(2)
}, 30_000)

test("★ a server that reports no usage doesn't leave the trigger on a stale number", async () => {
  const run = reader({ context: 65_536, usage: false }), space = cli(run, 65_536, 4_000)
  finished(run, (await space.run(["-p", ASK], { timeoutMs: 25_000 })).stdout)
}, 30_000)

test("★ no summary to be had: the turn goes on with what can be cleared", async () => {
  const run = reader({ context: 32_768, summary: () => ({ text: "" }) }), space = cli(run, 32_768, 1_500)
  finished(run, (await space.run(["-p", ASK], { timeoutMs: 25_000 })).stdout.replaceAll("x", ""))
}, 30_000)

// Its instructions alone are over the line, so the window reads full whatever is folded
test("a window too small for it to help isn't compacted before every round", async () => {
  const run = reader({ context: 22_400, files: 8 }), space = cli(run, 22_400, 200, 8, 4_096)
  expect((await space.run(["-p", ASK], { timeoutMs: 25_000 })).stdout).toContain(DONE)
  expect(run.summaries).toBeLessThanOrEqual(2)
}, 30_000)

test("★ killed while the summary is being written, the session goes on from where it was", async () => {
  let reached = false
  const run = reader({ context: 32_768, summary: (index) => { reached = true; return index === 0 ? { delayMs: 60_000, text: "never" } : { text: "GOAL: read the files" } } })
  const space = cli(run, 32_768, 2_800, 14, 8_192, "full")
  const child = space.spawn(["-p", ASK])
  for (let i = 0; i < 400 && !reached; i++) await Bun.sleep(25)
  expect(reached).toBe(true)
  child.kill("SIGKILL")
  await child.exited
  const read = run.prompts.length
  const resumed = await space.run(["--continue", "-p", "go on"], { timeoutMs: 25_000 })
  expect(resumed.stdout).toContain(DONE)
  expect(resumed.exit).toBe(0)
  expect({ overflows: run.overflows, unpaired: run.unpaired }).toEqual({ overflows: 0, unpaired: 0 })
  expect(run.prompts.length).toBe(15)
  expect(read).toBeLessThan(15)
  for (const messages of run.prompts.slice(read)) expect(JSON.stringify(messages)).toContain("go on")
  const store = new Store(space.database)
  try {
    const history = store.listAll(store.latestSession(space.root)!.id)
    // no half of a compaction: every message has something in it
    expect(history.filter((entry) => entry.info.role === "user" && entry.parts.length === 0)).toEqual([])
    expect(existsSync(space.database)).toBe(true)
  } finally { store.close() }
}, 40_000)
