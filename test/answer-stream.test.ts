/** What of a `-p` run reaches stdout, and when */
import { afterAll, describe, expect, test } from "bun:test"
import type { UIEvent } from "../src/agent/events.ts"
import { AnswerStream } from "../src/cli/answer-stream.ts"
import { setColorEnabled } from "../src/cli/theme.ts"
import type { TextPart, ToolPart } from "../src/session/schema.ts"
import { registerSecret } from "../src/util/redact.ts"
import { stubServer, workspace, type StubReply } from "./helpers/cli.ts"

const LONG = "A sentence of the answer, one of many. ".repeat(20)

function bench(options: { terminal?: boolean; markdown?: boolean } = {}) {
  let out = "", id = 0
  const aside: string[] = []
  const answer = new AnswerStream({ write: (text) => { out += text } }, (text) => aside.push(text), { terminal: false, markdown: false, ...options })
  const take = (event: object) => answer.take(event as UIEvent)
  const part = { sessionID: "s", messageID: "m", timeCreated: 1 }
  return {
    answer, aside, out: () => out,
    message: () => take({ type: "message.start", message: {} }),
    say(text: string, step = 7): void {
      const one: TextPart = { ...part, id: `p${++id}`, type: "text", text: "" }
      take({ type: "part.start", part: one })
      for (let at = 0; at < text.length; at += step) {
        one.text += text.slice(at, at + step)
        take({ type: "part.delta", part: one, delta: text.slice(at, at + step) })
      }
    },
    tool: () => take({ type: "tool.state", part: { ...part, id: `p${++id}`, type: "tool", callID: "c", tool: "read", state: { status: "pending" } } satisfies ToolPart }),
    take,
  }
}

describe("in a pipe", () => {
  test("★ nothing goes out before the run is over, however long the text", () => {
    const run = bench()
    run.message()
    run.say(LONG)
    expect(run.out()).toBe("")
    run.answer.end()
    expect(run.out()).toBe(`${LONG.trim()}\n`)
  })

  test("what the model says before a tool call goes to stderr, whole, and what it says last to stdout", () => {
    for (const remark of ["Let me look at the file.", LONG.trim()]) {
      const run = bench()
      run.message()
      run.say(remark)
      run.tool()
      expect([run.out(), run.aside]).toEqual(["", [remark]])
      run.message()
      run.say("It is empty.")
      run.answer.end()
      expect(run.out()).toBe("It is empty.\n")
      expect(run.aside).toHaveLength(1)
    }
  })

  test("only the last answer counts when a report wakes the run again", () => {
    const run = bench()
    run.message()
    run.say("Two scouts are on their way.")
    run.message()
    run.say("Both are back: it works.")
    run.answer.end()
    expect([run.out(), run.aside]).toEqual(["Both are back: it works.\n", ["Two scouts are on their way."]])
  })

  test("a reply that broke off counts for nothing, one that was cut off is continued", () => {
    const run = bench()
    run.message()
    run.say("The first att")
    run.take({ type: "message.restart", message: {} })
    run.say("The first half, ")
    run.take({ type: "message.end", message: { finish: "length" } })
    run.take({ type: "recovery", kind: "truncated", attempt: 1, limit: 2 })
    run.message()
    run.say("and the second.")
    run.answer.end()
    expect([run.out(), run.aside]).toEqual(["The first half, and the second.\n", []])
  })

  test("a key is masked, however the stream cuts it", () => {
    registerSecret("sk-a-key-of-the-user")
    const run = bench()
    run.message()
    run.say(`${LONG}key sk-a-key-of-the-user and header Bearer abc.def then 密钥 sk-a-key-of-the-user`, 3)
    run.answer.end()
    expect(run.out()).toEndWith("key [redacted] and header Bearer [redacted] then 密钥 [redacted]\n")
  })
})

describe("in a terminal", () => {
  test("it goes out at once, and as markdown line by line", () => {
    const raw = bench({ terminal: true })
    raw.message()
    raw.say("Let me look ")
    expect(raw.out()).toBe("Let me look")
    raw.tool()
    expect([raw.out(), raw.aside]).toEqual(["Let me look\n", []])
    raw.message()
    raw.say("Done.")
    raw.answer.end()
    expect(raw.out()).toBe("Let me look\n\nDone.\n")

    setColorEnabled(false)
    afterAll(() => setColorEnabled(true))
    const shown = bench({ terminal: true, markdown: true })
    shown.message()
    shown.say("Some **bold** text\n\n- one\n- two")
    expect(shown.out()).toBe("Some bold text\n\n• one\n")
    shown.answer.end()
    expect(shown.out()).toBe("Some bold text\n\n• one\n• two\n")
  })
})

/** A reply in many pieces, a line every few milliseconds. @param end after how many lines, and how */
function lines(end: { at: number; broken?: boolean } = { at: Infinity }, sent: (line: number) => void = () => {}): Response {
  const encoder = new TextEncoder()
  let line = 0
  const piece = (choice: object) => encoder.encode(`data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: null, ...choice }] })}\n\n`)
  return new Response(new ReadableStream({
    async pull(controller) {
      await Bun.sleep(2)
      if (line >= end.at) {
        if (end.broken) return controller.error(new Error("gone"))
        controller.enqueue(piece({ finish_reason: "stop" }))
        return controller.close()
      }
      controller.enqueue(piece({ delta: { content: `line ${line++} of the answer\n` } }))
      sent(line)
    },
  }), { headers: { "content-type": "text/event-stream" } })
}

test("★ in a pipe a script gets the final answer alone, whatever long text came before it", async () => {
  const remark = "I will look at every file of the project first. ".repeat(60)
  const cases: Record<string, (turn: number) => StubReply | Response> = {
    "a connection that broke off": (turn) => turn === 0 ? lines({ at: 60, broken: true }) : { text: "FINAL ANSWER" },
    "a tool call behind it": (turn) => turn === 0 ? { text: remark, tools: [{ name: "glob", args: { pattern: "*" } }] } : { text: "FINAL ANSWER" },
    "a call written as text": (turn) => turn === 0 ? { text: `${remark}<tool_call>\n{"name":"glob","arguments":{"pattern":"*"}}\n</tool_call>` } : { text: "FINAL ANSWER" },
  }
  await Promise.all(Object.entries(cases).map(async ([name, reply]) => {
    let turn = 0
    const server = stubServer((body) => body.tools?.length ? reply(turn++) : { text: "title" }), space = workspace(server)
    try {
      const { exit, stdout } = await space.run(["-p", "go"])
      expect({ name, exit, stdout, requests: turn }).toEqual({ name, exit: 0, stdout: "FINAL ANSWER\n", requests: 2 })
    } finally {
      space.remove()
      await server.stop()
    }
  }))
}, 30_000)

test("★ stopped in the middle of its answer, a run keeps what it wrote and says so with its exit code", async () => {
  let reached = (): void => {}
  const written = new Promise<void>((resolve) => { reached = resolve })
  const server = stubServer(() => lines(undefined, (line) => { if (line === 40) reached() })), space = workspace(server)
  try {
    const child = space.spawn(["-p", "go"]), stderr = new Response(child.stderr).text(), stdout = new Response(child.stdout).text()
    await written
    child.kill("SIGINT")
    expect(await child.exited).toBe(130)
    const out = await stdout
    expect(out).toStartWith("line 0 of the answer\nline 1 of the answer\n")
    expect(out).toEndWith("\n")
    expect(await stderr).toContain("interrupted")
  } finally {
    space.remove()
    await server.stop()
  }
}, 30_000)

test("a reader that is gone when the answer comes shows in the exit code", async () => {
  const server = stubServer(() => lines({ at: 200 })), space = workspace(server)
  try {
    const child = space.spawn(["-p", "go"])
    await (child.stdout as ReadableStream<Uint8Array>).cancel()
    expect(await child.exited).toBe(141)
  } finally {
    space.remove()
    await server.stop()
  }
}, 30_000)
