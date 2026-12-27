/** What a host sees while the model is slow, the window fills up or the server is gone */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { join } from "node:path"
import type { StubReply } from "./helpers/cli.ts"
import { blocks, drive, lastText, scripted, type Wire } from "./helpers/driver.ts"

// Every test starts processes, and the machine may be busy
setDefaultTimeout(60_000)

const AUTO = { permission: "auto", classifier: { enabled: false } }
const system = (subtype: string) => (line: Wire): boolean => line["type"] === "system" && line["subtype"] === subtype

/** Pieces of a Chat Completions stream with a pause after each */
function slowly(deltas: object[], finish: string, pauseMs: number): Response {
  const encoder = new TextEncoder(), chunk = (delta: object, finish_reason: string | null, extra: object = {}) =>
    encoder.encode(`data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`)
  return new Response(new ReadableStream({ async start(controller) {
    for (const delta of deltas) {
      controller.enqueue(chunk(delta, null))
      await Bun.sleep(pauseMs)
    }
    controller.enqueue(chunk({}, finish, { usage: { prompt_tokens: 10, completion_tokens: 50, total_tokens: 60 } }))
    controller.enqueue(encoder.encode("data: [DONE]\n\n"))
    controller.close()
  } }), { headers: { "content-type": "text/event-stream" } })
}

test("a slow answer shows as it grows, twice a second at most, and a slow call names its file", async () => {
  const args = JSON.stringify({ filePath: "notes.md", content: "a line of the file\n".repeat(60) })
  const { bench } = scripted((_body, turn) => turn === 0
    ? slowly([{ reasoning_content: "Let me " }, { reasoning_content: "think." }, ...Array.from({ length: 12 }, (_, at) => ({ content: `word${at} ` })),
      { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write", arguments: "" } }] },
      ...Array.from({ length: 10 }, (_, at) => ({ tool_calls: [{ index: 0, function: { arguments: args.slice(at * 120, at === 9 ? undefined : (at + 1) * 120) } }] }))], "tool_calls", 110)
    : { text: "Written." }, AUTO)
  const d = drive(bench)
  d.user("write the notes")
  await d.result()
  // On a busy machine the short answer behind the call has a line too
  const called = d.lines.findIndex((line) => blocks([line], "tool_use").length > 0), partials = d.lines.slice(0, called).filter(system("partial")), texts = partials.filter((line) => line["phase"] === "text"), tools = partials.filter((line) => line["phase"] === "tool")
  expect(texts.length).toBeGreaterThanOrEqual(2)
  for (const [at, line] of texts.entries()) {
    expect(line["text"]).toStartWith("word0 ")
    if (at > 0) expect(line["text"].length).toBeGreaterThan(texts[at - 1]!["text"].length)
  }
  expect(tools.at(-1)).toMatchObject({ tool_name: "Write", target: join(bench.root, "notes.md") })
  // About 2.7 s of stream
  expect(partials.length).toBeLessThanOrEqual(8)
  // The message they are about is the one that comes, and none comes behind it
  const answer = d.lines.findIndex((line) => blocks([line], "text").some((one) => one["text"].startsWith("word0")))
  expect(texts[0]!["message_id"]).toBe(d.lines[answer]!["message"].id)
  expect(d.lines.indexOf(texts.at(-1)!)).toBeLessThan(answer)
  expect(d.lines.slice(called).some((line) => line["phase"] === "tool")).toBe(false)
  await d.end()
})

describe("a full window", () => {
  const LIMIT = { limit: { context: 40_000, output: 4_000 } }

  test("between two turns: the lines of a compaction, then a result that belongs to no message", async () => {
    const { bench } = scripted((body) => ({ text: `Answer. ${"x".repeat(400)}`, promptTokens: lastText(body).includes("third") ? 39_000 : 2_000 }), AUTO, LIMIT)
    const d = drive(bench)
    for (const [at, text] of ["first", "second", "third"].entries()) {
      d.user(`the ${text} question`)
      await d.result(at + 1)
    }
    const behind = await d.wait((line) => line["type"] === "result" && line["origin"] !== undefined)
    expect(behind).toMatchObject({ origin: { kind: "task-notification" }, num_turns: 0, is_error: false })
    const at = (fits: (line: Wire) => boolean) => d.lines.findIndex(fits)
    const steps = [at((line) => line["status"] === "compacting"), at((line) => line["compact_result"] === "success"), at(system("compact_boundary")), at((line) => line["origin"] !== undefined)]
    expect(steps.every((one, index) => one > (steps[index - 1] ?? 0))).toBe(true)
    expect(d.lines[steps[2]!]).toMatchObject({ compact_metadata: { trigger: "auto", pre_tokens: expect.any(Number), post_tokens: expect.any(Number) } })
    // The conversation goes on
    d.user("the fourth question")
    expect(await d.result(4)).toMatchObject({ subtype: "success", num_turns: 1 })
    await d.end()
    expect(d.lines.filter(system("compact_boundary"))).toHaveLength(1)
  })

  test("inside a turn: the same lines, and the turn still has one result", async () => {
    let round = 0
    // Its own words fill the window: old results could be set aside without a summary
    const { bench } = scripted((body): StubReply => round < 8
      ? { text: `Round ${round}. ${Array.from({ length: 2_500 }, (_, at) => `word${round}${at}`).join(" ")}`, tools: [{ name: "bash", args: { command: `echo ${round++}` } }], promptTokens: Math.ceil(JSON.stringify(body).length / 3.6) }
      : { text: "ALL DONE" }, AUTO, LIMIT)
    const d = drive(bench)
    d.user("go through all of it")
    expect(await d.result()).toMatchObject({ result: "ALL DONE", is_error: false })
    const boundary = d.lines.findIndex(system("compact_boundary"))
    expect(boundary).toBeGreaterThan(0)
    expect(boundary).toBeLessThan(d.lines.findIndex((line) => line["type"] === "result"))
    await d.end()
    expect(d.lines.filter((line) => line["type"] === "result")).toHaveLength(1)
  })
})

describe("trouble with the server", () => {
  test("nobody at the address: every new try is said with its reason, and stopping ends it", async () => {
    const { bench } = scripted(() => ({}), { providers: { stub: { type: "openai-chat", baseURL: "http://127.0.0.1:9/v1", noKey: true, models: { m: {} } } } })
    const d = drive(bench)
    d.user("hi")
    expect(await d.wait(system("api_retry"))).toMatchObject({ attempt: 1, max_retries: expect.any(Number), retry_delay_ms: expect.any(Number), error: "endpoint_unreachable" })
    await d.control({ subtype: "interrupt" })
    expect(await d.result()).toMatchObject({ subtype: "error_during_execution" })
    expect((await d.end()).exit).toBe(130)
  })

  test("a step limit ends the turn with a result that says so", async () => {
    const { bench } = scripted((body): StubReply => body.tools?.length && body.tool_choice !== "none" && !JSON.stringify(body.messages.at(-1)).includes("maximum")
      ? { tools: [{ name: "bash", args: { command: `echo ${Math.random()}` } }] } : { text: "So far I did this." }, AUTO)
    const d = drive(bench, ["--max-turns", "3"])
    d.user("go on for ever")
    expect(await d.result()).toMatchObject({ subtype: "error_max_turns", is_error: true })
    await d.end()
  })
})

test("a subagent stopped with the turn, spared, or woken by a message", async () => {
  const { bench } = scripted((body): StubReply => {
    const text = JSON.stringify(body.messages), last = lastText(body)
    if (!text.includes("send slow")) {
      if (last.includes("one more thing")) return { text: "Second report." }
      return text.includes("quick job") ? { text: "First report.", delayMs: 700 } : { text: "Never.", delayMs: 20_000 }
    }
    if (last.includes("send slow")) return { tools: [{ name: "task", args: { name: `slow${body.messages.length}`, prompt: "Take your time" } }] }
    if (last.includes("send quick")) return { tools: [{ name: "task", args: { name: "quick", prompt: "A quick job" } }] }
    if (last.includes("ask it again")) return { tools: [{ name: "message", args: { to: "quick", text: "one more thing" } }] }
    if (last.includes("take a while")) return { text: "Hm.", delayMs: 15_000 }
    return { text: "ok" }
  }, AUTO)
  const d = drive(bench)
  const tasks = () => d.lines.findLast(system("background_tasks_changed"))!["tasks"] as Wire[]
  d.user("send slow")
  await d.result()
  expect(tasks()).toHaveLength(1)
  const slow = d.lines.find(system("task_started"))!["task_id"]

  d.user("take a while")
  await d.wait((line) => line["type"] === "command_lifecycle" && line["state"] === "started", { from: d.lines.findIndex((line) => line["type"] === "result") })
  await Bun.sleep(200)
  await d.control({ subtype: "interrupt", spare_background_tasks: true })
  await d.result(2)
  expect(tasks()).toHaveLength(1)
  await d.control({ subtype: "interrupt" })
  expect(await d.wait(system("task_notification"))).toMatchObject({ task_id: slow, status: "stopped" })
  await d.wait((line) => system("background_tasks_changed")(line) && line["tasks"].length === 0)

  const from = d.lines.length
  d.user("send quick")
  const first = await d.wait((line) => system("task_notification")(line) && line["status"] === "completed", { from })
  await d.wait((line) => line["isSynthetic"] === true && line["message"].content.includes("First report."), { from })
  await d.wait((line) => line["type"] === "result", { from: d.lines.findIndex((line) => line["isSynthetic"] === true) })
  const again = d.lines.length
  d.user("ask it again")
  // The same agent goes on: the same task, started again
  const woken = await d.wait(system("task_started"), { from: again })
  expect(woken).toMatchObject({ task_id: first["task_id"], tool_use_id: blocks(d.lines, "tool_use").at(-1)!["id"] })
  expect(woken["tool_use_id"]).not.toBe(first["tool_use_id"])
  await d.wait((line) => line["isSynthetic"] === true && line["message"].content.includes("Second report."), { from: again })
  // The end comes first, then what was found: that way round hosts put the two together
  const order = d.lines.slice(from).flatMap((line) => system("task_notification")(line) ? ["end"] : line["isSynthetic"] === true ? ["report"] : [])
  expect(order).toEqual(["end", "report", "end", "report"])
  await d.end()
})
