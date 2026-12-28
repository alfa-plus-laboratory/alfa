/** What of a `-p` run reaches stdout, and when */
import { afterAll, describe, expect, test } from "bun:test"
import type { UIEvent } from "../src/agent/events.ts"
import { AnswerStream } from "../src/cli/answer-stream.ts"
import { setColorEnabled } from "../src/cli/theme.ts"
import type { TextPart, ToolPart } from "../src/session/schema.ts"
import { registerSecret } from "../src/util/redact.ts"
import { stubServer, workspace } from "./helpers/cli.ts"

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
  test("★ the answer goes out while it is written, once it is longer than a remark", () => {
    const run = bench()
    run.message()
    run.say(LONG)
    expect(run.out().length).toBeGreaterThan(LONG.length - 60)
    expect(LONG.startsWith(run.out())).toBe(true)
    run.answer.end()
    expect(run.out()).toBe(`${LONG.trim()}\n`)
  })

  test("what the model says before a tool call goes to stderr, whole, and what it says last to stdout", () => {
    const run = bench()
    run.message()
    run.say("Let me look at the file.")
    expect(run.out()).toBe("")
    run.tool()
    expect(run.aside).toEqual(["Let me look at the file."])
    run.message()
    run.say("It is empty.")
    run.answer.end()
    expect(run.out()).toBe("It is empty.\n")
    expect(run.aside).toHaveLength(1)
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

/** A reply that never ends, a line every few milliseconds */
function endless(): Response {
  const encoder = new TextEncoder()
  let line = 0
  return new Response(new ReadableStream({
    async pull(controller) {
      await Bun.sleep(5)
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: `line ${line++} of the answer\n` }, finish_reason: null }] })}\n\n`))
    },
  }), { headers: { "content-type": "text/event-stream" } })
}

test("★ stopped in the middle of its answer, a run keeps what it wrote and says so with its exit code", async () => {
  const server = stubServer(() => endless()), space = workspace(server)
  try {
    const child = space.spawn(["-p", "go"]), stderr = new Response(child.stderr).text()
    let out = ""
    for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
      if (out === "") child.kill("SIGINT")
      out += new TextDecoder().decode(chunk)
    }
    expect(await child.exited).toBe(130)
    expect(out).toStartWith("line 0 of the answer\nline 1 of the answer\n")
    expect(out).toEndWith("\n")
    expect(await stderr).toContain("interrupted")
  } finally {
    space.remove()
    await server.stop()
  }
}, 30_000)

test("a reader that has seen enough ends the run", async () => {
  const server = stubServer(() => endless()), space = workspace(server)
  try {
    const child = space.spawn(["-p", "go"])
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader()
    await reader.read()
    await reader.cancel()
    expect(await child.exited).toBe(141)
  } finally {
    space.remove()
    await server.stop()
  }
}, 30_000)
