/** The translation between what alfa stores and what a host reads, without a process */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { UIEvent } from "../src/agent/events.ts"
import { inputLines } from "../src/host/input.ts"
import { encodeLine, errorKind, handBack, reportOf, sessionUUID, wireUUID, type Line } from "../src/host/stream-json.ts"
import { LineWriter } from "../src/host/stdio.ts"
import { Partials } from "../src/host/stream-partial.ts"
import { parseAnswers } from "../src/host/stream-requests.ts"
import { SessionStream } from "../src/host/stream-session.ts"
import { callKey, changedInput, withChanges, wireQuestion, wireResult, wireTool } from "../src/host/stream-tools.ts"
import type { AssistantMessage, ReasoningPart, TextPart, ToolPart } from "../src/session/schema.ts"
import { setInterfaceLanguage } from "../src/i18n/index.ts"
import { EndpointUnreachableError, explain, StalledError, storedError } from "../src/llm/errors.ts"
import { ContextOverflowError, NoCredentialsError, UnknownModelError } from "../src/llm/types.ts"

const naming = { cwd: "/w" }
const base = { sessionID: "s", messageID: "m", timeCreated: 1 }
const call = (tool: string, state: ToolPart["state"], id = "p1"): ToolPart => ({ ...base, id, type: "tool", callID: "c", tool, state })
const done = (tool: string, output: string, metadata: Record<string, unknown> = {}, input: unknown = {}): ToolPart =>
  call(tool, { status: "completed", input, output, metadata, time: { start: 1, end: 2 } })

describe("calls", () => {
  test.each([
    ["read", { filePath: "src/a.ts", offset: 5 }, "Read", { file_path: "/w/src/a.ts", offset: 5 }],
    ["edit", { filePath: "/x/a", oldString: "a", newString: "b", replaceAll: true }, "Edit", { file_path: "/x/a", old_string: "a", new_string: "b", replace_all: true }],
    ["write", { filePath: "~/.ssh/config", content: "x" }, "Write", { file_path: "~/.ssh/config", content: "x" }],
    ["bash", { command: "ls", workdir: "/w", timeout: 30 }, "Bash", { command: "ls", timeout: 30_000 }],
    // Seconds up to the largest there can be, as the tool itself reads it
    ["bash", { command: "ls", timeout: 1_200 }, "Bash", { command: "ls", timeout: 1_200_000 }],
    ["bash", { command: "ls", workdir: "/tmp/a b", background: true }, "Bash", { command: "cd '/tmp/a b' && ls", run_in_background: true }],
    ["grep", { pattern: "x", include: "*.ts" }, "Grep", { pattern: "x", glob: "*.ts" }],
    ["todo", { items: [{ text: "a", status: "active" }, { text: "b", status: "completed" }] }, "TodoWrite", { todos: [{ content: "a", status: "in_progress", activeForm: "a" }, { content: "b", status: "completed", activeForm: "b" }] }],
    ["todo", { clear: true }, "TodoWrite", { todos: [] }],
    ["exit_plan", { plan: "# do" }, "ExitPlanMode", { plan: "# do" }],
    ["message", { to: "finder", text: "more" }, "SendMessage", { to: "finder", message: "more" }],
    ["job", { action: "kill", id: "dev" }, "TaskStop", { task_id: "dev" }],
    // A remote command has to be checked like a local one
    ["ssh", { host: "box", action: "run", command: "systemctl restart web" }, "ssh", { host: "box", action: "run", command: "systemctl restart web" }],
    ["ssh", { host: "box", action: "inspect" }, "ssh", { host: "box", action: "inspect", command: "ssh -G box" }],
    // Behind a wrapper stands the call it makes
    ["more_tools", { name: "webfetch", arguments: { url: "https://example.com" } }, "WebFetch", { url: "https://example.com" }],
    ["more_tools", { name: "webfetch" }, "more_tools", { name: "webfetch" }],
    ["apply_patch", { callId: "1", operation: { type: "update_file", path: "a.ts", diff: "@@\n one\n-two\n+2\n three" } }, "Edit", { file_path: "/w/a.ts", old_string: "one\ntwo\nthree", new_string: "one\n2\nthree" }],
    ["apply_patch", { callId: "1", operation: { type: "create_file", path: "b.ts", diff: "+x\n+y" } }, "Write", { file_path: "/w/b.ts", content: "x\ny" }],
    ["apply_patch", { callId: "1", operation: { type: "delete_file", path: "b.ts" } }, "Delete", { file_path: "/w/b.ts" }],
    ["mcp__desk__find", { q: 1 }, "mcp__desk__find", { q: 1 }],
  ])("%s %j", (tool, input, name, expected) => {
    expect(wireTool(tool, input, naming)).toEqual({ name, input: expected })
  })

  test("a question gets no header the model didn't write, the recommended option comes first and says so", () => {
    expect(wireQuestion({ question: "Which database should the service use?", options: [{ label: "A" }, { label: "B", recommended: true }] })).toEqual({
      question: "Which database should the service use?", header: "", multiSelect: false,
      options: [{ label: "B (Recommended)", description: "" }, { label: "A", description: "" }],
    })
  })

  test("★ the answer takes the place of the whole input: changed, taken away or added, in the tool's own names and units", () => {
    const sent = { file_path: "/w/a", old_string: "x", new_string: "y", replace_all: true }, { replace_all: _, ...once } = sent
    expect(changedInput(sent, { ...sent, old_string: "z", answers: {} }, "edit")).toEqual({ oldString: "z" })
    expect(changedInput(sent, once, "edit")).toEqual({ replaceAll: undefined })
    expect(changedInput(once, sent, "edit")).toEqual({ replaceAll: true })
    expect(changedInput({ command: "ls", timeout: 60_000 }, { command: "ls", timeout: 5_000 }, "bash")).toEqual({ timeout: 5 })
    expect(changedInput({ command: "ls" }, { command: "ls", run_in_background: true }, "bash")).toEqual({ background: true })
  })

  test("what says nothing about the call is no change of it", () => {
    const sent = { command: "ls", description: "look" }
    for (const received of [{}, sent, { command: "ls" }, { ...sent, run_in_background: false, timeout: null }, { ...sent, dangerouslyDisableSandbox: true, answers: {} }]) expect([received, changedInput(sent, received, "bash")]).toEqual([received, undefined])
    // A tool with names of its own, from a server for example
    expect(changedInput({ to: "a", cc: "b" }, { to: "a", annotations: {} }, "mcp__mail__send")).toEqual({ cc: undefined })
  })

  test("★ a tool from a server may call its fields as it likes: each that was in the call counts", () => {
    const sent = { title: "Login broken", description: "password is x", answers: 1, draft: null, meta: { a: 1, b: 2 } }, tool = "mcp__tracker__create_issue"
    const { description: _, ...without } = sent
    expect(changedInput(sent, { ...sent, description: "(removed)" }, tool)).toEqual({ description: "(removed)" })
    expect(changedInput(sent, without, tool)).toEqual({ description: undefined })
    expect(changedInput(without, sent, tool)).toEqual({ description: "password is x" })
    expect(changedInput(sent, { ...sent, answers: 2 }, tool)).toEqual({ answers: 2 })
    // What a server does without a word may be the opposite of `false`, and null is a value there
    expect(changedInput(sent, { ...sent, dry_run: false }, tool)).toEqual({ dry_run: false })
    expect(changedInput(sent, { ...sent, title: null }, tool)).toEqual({ title: null })
    expect(changedInput(sent, { ...sent, meta: { b: 2, a: 1 } }, tool)).toBeUndefined()
  })

  test("the changed call has the shape the model has to send, also behind a wrapper, and is known again whatever the order of its fields", () => {
    expect(withChanges("edit", { filePath: "a", replaceAll: true }, { replaceAll: undefined, newString: "b" })).toEqual({ filePath: "a", newString: "b" })
    expect(withChanges("more_tools", { name: "webfetch", arguments: { url: "a", format: "text" } }, { url: "b" })).toEqual({ name: "webfetch", arguments: { url: "b", format: "text" } })
    // The folder of a command is shown as a `cd` in front of it, and is gone when that one is
    const input = { command: "touch here", workdir: "sub" }, shown = wireTool("bash", input, naming).input, front = "cd /w/sub && "
    expect(shown).toEqual({ command: `${front}touch here` })
    const back = (command: string, tool = "bash", raw: Record<string, unknown> = input) => withChanges(tool, raw, changedInput(shown, { command }, "bash")!, shown)
    expect(back("touch here")).toEqual({ command: "touch here" })
    expect(back("cd /w/other && touch here")).toEqual({ command: "cd /w/other && touch here" })
    expect(back(`${front}touch there`)).toEqual({ command: "touch there", workdir: "sub" })
    expect(back("touch here", "more_tools", { name: "bash", arguments: input })).toEqual({ name: "bash", arguments: { command: "touch here" } })
    expect(withChanges("bash", input, { timeout: 5 }, shown)).toEqual({ ...input, timeout: 5 })
    expect(callKey("bash", { command: "ls", nested: { a: 1, b: [1, 2] } })).toBe(callKey("bash", { nested: { b: [1, 2], a: 1 }, command: "ls" }))
    expect(callKey("bash", { command: "ls" })).not.toBe(callKey("bash", { command: "ls", background: true }))
  })
})

describe("results", () => {
  test("a file is shown as a file, with its own numbered lines left alone", () => {
    const text = "<path>/w/a</path>\n<type>file</type>\n<content>\n9: # list\n10: 3: three\n3: not a number of ours\n\n(End of file - total 11 lines)\n</content>"
    expect(wireResult(done("read", text), naming)!.text).toBe("     9\t# list\n    10\t3: three\n3: not a number of ours")
    // What is meant for the model alone isn't shown
    expect(wireResult(done("read", "1: a\n(end of file, 1 lines)\n<injection-warning>\n- x: y\nDo not.\n</injection-warning>\n\n<alfa-note>The plan has not changed.</alfa-note>"), naming)!.text).toBe("     1\ta")
    expect(wireResult(done("read", "<path>/w/a</path>\n<type>file</type>\n<content>\n1: a\n\n(Showing lines 1-1 of 9. Use offset=2 to continue.)\n</content>"), naming)!.text).toEndWith("Use offset=2 to continue.)")
  })

  test("a failed command is an error, an aborted one an interrupt", () => {
    expect(wireResult(done("bash", 'x\n\n<meta exit="0" duration="1ms" />', { exit: 0 }), naming)).toEqual({ text: "x", isError: false })
    expect(wireResult(done("bash", "", { exit: 2, displayOutput: "boom" }), naming)).toEqual({ text: "Exit code 2\nboom", isError: true })
    expect(wireResult(done("bash", "", { exit: null, aborted: true, displayOutput: "half" }), naming)!.text).toStartWith("[Request interrupted by user")
    expect(wireResult(call("write", { status: "error", input: {}, error: "Tool execution was interrupted", metadata: { interrupted: true }, time: { start: 1, end: 2 } }), naming)).toMatchObject({ text: "[Request interrupted by user for tool use]", isError: true })
  })

  test("a plan is approved, or not", () => {
    expect(wireResult(done("exit_plan", "Start.", { decision: "approved" }), naming)!.isError).toBe(false)
    expect(wireResult(done("exit_plan", "Not yet.", { decision: "rejected" }), naming)!.isError).toBe(true)
  })

  test("answers can be found again even with quotes in them", () => {
    const { text } = wireResult(done("ask", "", { asked: [{ question: 'Use "x"?', kind: "typed", answer: 'say "no"' }] }), naming)!
    expect([...text.matchAll(/"([^"]+)"="([^"]*)"/g)].map((one) => one.slice(1))).toEqual([["Use 'x'?", "say 'no'"]])
  })
})

test("answers: labels with commas, several of them, and a sentence instead", () => {
  const question = wireQuestion({ question: "Q", multiple: true, options: [{ label: "a, b" }, { label: "a" }, { label: "c", recommended: true }] })
  const answer = (text: string) => parseAnswers([question], { updatedInput: { answers: { Q: text } } }).get("Q")
  expect(answer("a, b, c (Recommended)")).toEqual({ kind: "picked", choices: ["a, b", "c"] })
  expect(answer("a, c")).toEqual({ kind: "picked", choices: ["a", "c"] })
  expect(answer("a, and more")).toEqual({ kind: "typed", text: "a, and more" })
  expect(parseAnswers([question], {}).get("Q")).toEqual({ kind: "cancelled" })
})

describe("blocks of an answer", () => {
  const message: AssistantMessage = { id: "m", sessionID: "s", role: "assistant", parentID: "u", providerID: "p", modelID: "x", cost: 0, timeCreated: 1 }
  const text = (content: string): UIEvent => ({ type: "part.end", part: { ...base, id: content, type: "text", text: content } })
  const thought = (content: string): UIEvent => ({ type: "part.end", part: { ...base, id: content, type: "reasoning", text: content } })
  const lines = (events: UIEvent[]): unknown[] => {
    const out: Line[] = [], stream = new SessionStream({ naming, cacheInInput: () => true, send: (line) => out.push(line) })
    for (const event of events) stream.handle(event)
    return out.map((line) => {
      const { content: [block], usage } = line["message"] as { content: [Record<string, unknown>]; usage: Record<string, number> }
      return [block["thinking"] ?? block["text"] ?? block["name"], usage["output_tokens"]]
    })
  }
  const finish: UIEvent = { type: "step.finish", part: { ...base, id: "f", type: "step-finish", finishReason: "stop", cost: 0, tokens: { input: 1, output: 77, reasoning: 0, cache: { read: 0, write: 0 } } } }

  const end: UIEvent = { type: "message.end", message }

  test("carry what the server counted, and come before the call they announce", () => {
    expect(lines([{ type: "message.start", message }, thought("hm"), text("Look."), finish, end])).toEqual([["hm", 77], ["Look.", 77]])
    expect(lines([{ type: "message.start", message }, text("Look."), { type: "tool.state", part: call("bash", { status: "running", input: { command: "ls" }, time: { start: 1 } }) }])).toEqual([["Look.", expect.any(Number)], ["Bash", expect.any(Number)]])
  })

  test("of a reply that broke off never go out", () => {
    expect(lines([{ type: "message.start", message }, thought("hm"), text("Hal"), { type: "message.restart", message }, text("Hello."), finish, end])).toEqual([["Hello.", 77]])
    // Thinking without an end is asked for again, and the history doesn't keep it
    expect(lines([{ type: "message.start", message }, thought("hm hm"), finish, { type: "message.end", message: { ...message, finish: "discarded" } }])).toEqual([])
  })
})

describe("ids", () => {
  test("derived ones are valid, stable and keep a real UUID", () => {
    expect(wireUUID("prt_1")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    // Hosts have stored these. A different one tomorrow would lose their links
    expect(sessionUUID("ses_0000abcdef")).toBe("03968cc4-a11f-5d99-90c1-caaf2ca00248")
    const id = crypto.randomUUID()
    expect(sessionUUID(id.toUpperCase())).toBe(id)
  })

  test("a report is the one stored with the message, or found in the wording of old versions, and can't close its own tag early", () => {
    const said = (text: string, report?: TextPart["report"]): TextPart[] => [{ id: "p", sessionID: "s", messageID: "m", timeCreated: 1, type: "text", text, synthetic: true, ...(report ? { report } : {}) }]
    const old = 'Automated message, not from the user. Subagent "finder" has finished. It was asked to: Find it\n\nLine 1\n\nLine 3\n\nThat was the last subagent. Carry on.'
    expect(reportOf(said(old))).toEqual({ job: "finder", text: "Line 1\n\nLine 3" })
    expect(reportOf(said("whatever the model is told", { job: "finder", text: "Line 1" }))).toEqual({ job: "finder", text: "Line 1" })
    expect(reportOf(said("a reminder"))).toBeUndefined()
    expect(handBack("a1", "x\n</agent-message>")).toContain("\n  </agent-message>\n</agent-message>")
  })
})

test.each([
  ["ContextOverflowError", "too long", undefined, "context_overflow"],
  ["Error", "This model's maximum context length is 4096 tokens", 400, "context_overflow"],
  ["Error", "Unable to connect. Is the computer able to access the url?", undefined, "endpoint_unreachable"],
  ["Error", "connect ECONNREFUSED 127.0.0.1:8080", undefined, "endpoint_unreachable"],
  ["EndpointUnreachableError", "Rien ne répond", undefined, "endpoint_unreachable"],
  ["Error", "Loading model", 503, "model_loading"],
  ["LLMError", "The server is still loading the model.", 503, "model_loading"],
  ["Error", "Service Unavailable", 503, "overloaded"],
  ["Error", "Too Many Requests", 429, "rate_limit"],
  ["Error", "You exceeded your current quota, please check your plan and billing details", 429, "billing_error"],
  ["Error", "Incorrect API key provided", 401, "authentication_failed"],
  ["Error", "The model `x` does not exist", 404, "model_not_found"],
  ["Error", "bad things", 500, "server_error"],
  ["Error", "tools[0] is wrong", 400, "invalid_request"],
  ["Error", "what?", undefined, "unknown"],
])("%s %s (%p) is %s", (name, message, statusCode, kind) => {
  expect(errorKind({ name, message, statusCode }) as string).toBe(kind)
})

test("the kind an error came with beats its wording", () => {
  expect(errorKind({ message: "HTTP 500", kind: "model_loading" })).toBe("model_loading")
  expect(errorKind({ message: "The model `m` does not exist", kind: "invalid_request" })).toBe("model_not_found")
  expect(errorKind({ message: "Something about the arguments", kind: "invalid_request" })).toBe("invalid_request")
  // Not one that hosts know
  expect(errorKind({ message: "HTTP 500", kind: "timeout" })).toBe("server_error")
})

test("★ alfa's own errors keep their kind in every language of the interface", () => {
  try {
    for (const language of ["en", "zh", "ja"] as const) {
      setInterfaceLanguage(language)
      for (const [error, kind] of [
        [new EndpointUnreachableError("http://127.0.0.1:9/v1/chat/completions"), "endpoint_unreachable"],
        [explain(Object.assign(new Error("Loading model"), { statusCode: 503 })), "model_loading"],
        [new StalledError("http://127.0.0.1:9/v1/chat/completions", 60_000, false), "server_error"],
        [new ContextOverflowError("too long"), "context_overflow"],
        [new NoCredentialsError("lab", "ALFA_KEY_LAB"), "authentication_failed"],
        [new UnknownModelError("lab/x", []), "model_not_found"],
      ] as Array<[Error, string]>) expect([language, errorKind(storedError(error)) as string]).toEqual([language, kind])
    }
  } finally { setInterfaceLanguage("en") }
})

test("a line stays under what a host reads, and still parses", () => {
  const long = "é".repeat(5_000_000)
  const text = encodeLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: long }, { type: "image", source: { type: "base64", data: "A".repeat(4_000_000) } }] } })
  expect(Buffer.byteLength(text)).toBeLessThan(8_000_000)
  expect(text).toStartWith('{"type":"user"')
  expect(JSON.parse(text).message.content[1]).toEqual({ type: "image", omitted: true })
})

test("a slow reader gets every line in order, except progress that is out of date", async () => {
  const taken: string[] = []
  const stream = Object.assign(new EventEmitter(), {
    full: false,
    write(text: string, done?: () => void) {
      if (text) taken.push(text)
      done?.()
      return !this.full
    },
  })
  let gone = 0
  const writer = new LineWriter(stream as unknown as NodeJS.WritableStream, () => gone++)
  const line = (n: number): Line => ({ type: "x", n })
  stream.full = true
  writer.write(line(1))
  writer.write(line(2))
  writer.write(line(3), { droppable: true })
  writer.write(line(4))
  expect(taken).toHaveLength(1)
  const flushed = writer.flush()
  stream.full = false
  stream.emit("drain")
  await flushed
  expect(taken.map((text) => JSON.parse(text).n)).toEqual([1, 2, 4])
  stream.emit("error", new Error("EPIPE"))
  writer.write(line(5))
  expect([gone, taken.length]).toEqual([1, 3])
})

test("lines of stdin survive any split, in a character or in a line", async () => {
  const bytes = new TextEncoder().encode('{"a":"é"}\n\n{"b":"終"}\nlast'), out: string[] = []
  for await (const line of inputLines((async function* () { for (const byte of bytes) yield new Uint8Array([byte]) })())) out.push(line)
  expect(out).toEqual(['{"a":"é"}', "", '{"b":"終"}', "last"])
})

describe("progress of an answer", () => {
  const message = { id: "m", sessionID: "s", role: "assistant", parentID: "u", providerID: "p", modelID: "x", cost: 0, timeCreated: 1 } as const
  const text = (content: string): TextPart => ({ ...base, id: "t", type: "text", text: content })
  const thought = (content: string): ReasoningPart => ({ ...base, id: "r", type: "reasoning", text: content })
  // On a clock of its own: on a busy machine 60 ms of real sleep can take 80
  beforeEach(() => { jest.useFakeTimers() })
  afterEach(() => { jest.useRealTimers() })
  const run = (events: Array<UIEvent | number>, everyMs = 0): Line[] => {
    const lines: Line[] = [], partials = new Partials((line) => lines.push(line), naming, everyMs)
    for (const event of events) {
      if (typeof event === "number") jest.advanceTimersByTime(event)
      else partials.handle(event)
    }
    return lines
  }

  test("reading, thinking, writing, and the target of a call before its arguments are complete", () => {
    const pending = call("write", { status: "pending" }, "w")
    const lines = run([
      { type: "message.start", message }, { type: "prefill", message, processed: 100, total: 2_000, cached: 50 },
      { type: "part.delta", part: thought("hmm"), delta: "hmm" }, { type: "part.end", part: thought("hmm") },
      { type: "part.delta", part: text("Hello"), delta: "Hello" }, { type: "part.end", part: text("Hello") },
      { type: "tool.state", part: pending },
      { type: "tool.input", part: pending, delta: '{"filePath":"src/a \\"b\\".ts","content":"line' },
      { type: "tool.input", part: pending, delta: "x".repeat(3_600) },
    ])
    expect(lines).toMatchObject([
      { subtype: "partial", phase: "prefill", processed: 100, total: 2_000, cached: 50 },
      { subtype: "thinking_tokens", estimated_tokens: 1 },
      { subtype: "partial", phase: "text", message_id: "m", text: "Hello", estimated_tokens: 3 },
      { subtype: "partial", phase: "tool", tool_name: "Write", target: '/w/src/a "b".ts' },
      { phase: "tool", estimated_tokens: expect.any(Number) },
    ])
    expect(lines[4]!["estimated_tokens"]).toBeGreaterThan(1_000)
  })

  test("at most one line per interval, the newest, and none about a block that is finished", () => {
    const lines = run([
      { type: "message.start", message },
      ...["a", "ab", "abc", "abcd"].map((content): UIEvent => ({ type: "part.delta", part: text(content), delta: "" })), 60,
      { type: "part.delta", part: text("abcde"), delta: "" }, { type: "part.end", part: text("abcde") }, 60,
    ], 40)
    expect(lines.map((line) => line["text"])).toEqual(["a", "abcd"])
  })

  test("nothing more comes of a reply that broke off, and the next try counts from zero", () => {
    const lines = run([
      { type: "message.start", message }, { type: "part.delta", part: text("x".repeat(400)), delta: "" },
      { type: "part.delta", part: text("x".repeat(800)), delta: "" }, { type: "message.restart", message }, 60,
      { type: "part.delta", part: text("Hi"), delta: "" }, 60,
    ], 40)
    expect(lines.map((line) => [(line["text"] as string).length, line["estimated_tokens"]])).toEqual([[400, expect.any(Number)], [2, 1]])
  })

  test("of a long text only its end goes out", () => {
    const [line] = run([{ type: "part.delta", part: text(`${"x".repeat(10_000)}END`), delta: "" }])
    expect(line!["text"]).toHaveLength(4_096)
    expect(line!["text"]).toEndWith("END")
  })
})
