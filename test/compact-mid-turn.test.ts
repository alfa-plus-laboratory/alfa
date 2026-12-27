/**
 * Compaction between the rounds of one long turn, through the real CLI.
 *
 * The hook, the trigger and the persisting are each a few lines in three files, and every
 * way they went wrong was silent: the turn simply ran into the window. So the check is the
 * outcome — a stub endpoint that refuses a prompt over its window, like llama.cpp and vLLM
 * do, and a turn that needs several times that window to finish.
 */
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

interface Outcome { finished: boolean; overflows: number; compactions: number; prompts: any[][] }

/** One turn that reads `rounds` files of about `tokens` tokens each, one per round */
async function longTurn(options: { context: number; output: number; rounds: number; tokens: number; usage: boolean; prompt?: boolean }): Promise<Outcome> {
  const dir = mkdtempSync(join(tmpdir(), "alfa-mid-turn-")), root = join(dir, "workspace")
  const outcome: Outcome = { finished: false, overflows: 0, compactions: 0, prompts: [] }
  const size = (raw: string) => Math.ceil(raw.length / 3.6)
  let round = 0
  const server = Bun.serve({ port: 0, async fetch(request) {
    if (request.method !== "POST") return new Response("{}", { status: 404 })
    const raw = await request.text(), body = JSON.parse(raw)
    const tokens = size(raw)
    if (tokens > options.context) {
      outcome.overflows++
      return Response.json({ error: { message: `This model's maximum context length is ${options.context} tokens. However, you requested ${tokens} tokens.`, code: "context_length_exceeded" } }, { status: 400 })
    }
    const main = (body.tools?.length ?? 0) > 3
    if (main) outcome.prompts.push(body.messages)
    else if (raw.includes("You are compacting a coding session")) outcome.compactions++
    const read = main && round < options.rounds
    const delta = read
      ? { tool_calls: [{ index: 0, id: `call_${round}`, type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: `f${round++}.txt` }) } }] }
      : { content: main ? "ALL FILES READ" : "GOAL: read the files\nNEXT: read the next one" }
    const chunk = (choice: object, extra: object = {}) => ({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, ...choice }], ...extra })
    const chunks = [
      chunk({ delta, finish_reason: null }),
      chunk({ delta: {}, finish_reason: read ? "tool_calls" : "stop" }, options.usage ? { usage: { prompt_tokens: tokens, completion_tokens: 20, total_tokens: tokens + 20 } } : {}),
    ]
    return new Response(chunks.map(each => `data: ${JSON.stringify(each)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  } })
  try {
    mkdirSync(root)
    const config = join(dir, "config", "alfa"), provider = `fixture-${crypto.randomUUID()}`
    mkdirSync(config, { recursive: true })
    for (let i = 0; i < options.rounds; i++) writeFileSync(join(root, `f${i}.txt`), `file ${i} `.padEnd(40, "x").concat("\n").repeat(Math.ceil((options.tokens * 3.6) / 48)))
    writeFileSync(join(config, "config.json"), JSON.stringify({ check: false, language: { interface: "en" }, providers: { [provider]: { type: "openai-chat", baseURL: server.url.href, noKey: true, models: { m: { limit: { context: options.context, output: options.output } } } } } }))
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (key.startsWith("ALFA_") || key.startsWith("APCODE_")) delete env[key]
    Object.assign(env, { XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data"), ALFA_NO_UPDATE: "1" })
    const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/cli/main.ts"), "-c", root, "-m", `${provider}/m`, "--no-color", ...(options.prompt ? ["-p", "Read every file, one after the other."] : [])], { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" })
    if (!options.prompt) child.stdin.write("Read every file, one after the other.\n")
    child.stdin.end()
    const timeout = setTimeout(() => child.kill(), 25_000)
    outcome.finished = (await new Response(child.stdout).text()).includes("ALL FILES READ")
    clearTimeout(timeout)
    if (child.exitCode === null) child.kill()
    return outcome
  } finally { await server.stop(true); rmSync(dir, { recursive: true, force: true }) }
}

test("★ one turn that needs more than the window compacts on the way and finishes", async () => {
  const run = await longTurn({ context: 64_000, output: 8_000, rounds: 14, tokens: 6_000, usage: true })
  expect(run).toMatchObject({ finished: true, overflows: 0 })
  expect(run.compactions).toBeGreaterThan(0)
  // the first request after a compaction: the summary, the user's words, and at least the
  // round whose result the model had not seen yet
  const resumed = run.prompts.find(messages => JSON.stringify(messages[1]).includes("<session-summary>"))!
  expect(JSON.stringify(resumed[1])).toContain("Read every file, one after the other.")
  expect(resumed.slice(2).slice(-2).map(message => message.role)).toEqual(["assistant", "tool"])
}, 30_000)

test("★ -p compacts on the way too: a long unattended task is the one that needs it most", async () => {
  const run = await longTurn({ context: 64_000, output: 8_000, rounds: 14, tokens: 6_000, usage: true, prompt: true })
  expect(run).toMatchObject({ finished: true, overflows: 0 })
  expect(run.compactions).toBeGreaterThan(0)
}, 30_000)

test("★ a server that reports no usage doesn't leave the trigger on a stale number", async () => {
  const run = await longTurn({ context: 64_000, output: 8_000, rounds: 14, tokens: 6_000, usage: false })
  expect(run).toMatchObject({ finished: true, overflows: 0 })
}, 30_000)

test("★ a 32k local model finishes a turn that reads more than its window", async () => {
  const run = await longTurn({ context: 32_768, output: 4_096, rounds: 6, tokens: 3_000, usage: true })
  expect(run).toMatchObject({ finished: true, overflows: 0 })
}, 30_000)

// Its instructions alone are over the line, so the window reads full whatever is folded
test("a window too small for compaction to help isn't compacted before every round", async () => {
  const run = await longTurn({ context: 16_384 + 6_000, output: 4_096, rounds: 8, tokens: 200, usage: true })
  expect(run.finished).toBe(true)
  // one mid-turn, one at the turn boundary
  expect(run.compactions).toBeLessThanOrEqual(2)
}, 30_000)
