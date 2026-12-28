/**
 * What the loop does about a reply that gets the work nowhere (agent/recovery.ts), each with
 * its limit and the verdict behind it. Every one of these used to read as a finished turn, or
 * to run until the step limit.
 *
 * The model is a script; its tools run through the same wrapping and the same tool context as
 * from the SDK, and like the SDK it doesn't run them behind a reply that was cut off.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { z } from "zod"
import { answerText } from "../src/agent/answer.ts"
import { isSettled } from "../src/agent/loop.ts"
import { EMPTY_NOTE, EndlessWatch, invalidAgain, LEAKED_NOTE, NO_STEPS_LEFT, RepeatGuard, truncatedNote } from "../src/agent/recovery.ts"
import { findUnpairedToolCalls, toLLMMessages } from "../src/agent/to-model-messages.ts"
import { ContextOverflowError, type ModelInfo } from "../src/llm/types.ts"
import { moreTools } from "../src/tool/more_tools.ts"
import type { ToolContext, ToolDef } from "../src/tool/types.ts"
import { workspace } from "./helpers/cli.ts"
import { call as wireCall, finish, modelServer, text } from "./helpers/model-server.ts"
import { INFO, MODEL, scripted, tool, type Reply, type Scripted } from "./helpers/scripted.ts"

let open: Scripted[] = []
afterEach(() => { for (const each of open) each.store.close(); open = [] })
const setup: typeof scripted = (...args) => { const made = scripted(...args); open.push(made); return made }

const call = (name: string, args: unknown = {}): Reply => ({ calls: [{ tool: name, args }] })

// ─────────────────────────────────────────────── The same call again

describe("the same call again", () => {
  test("★ told the second time, refused from the third, over at the fifth", async () => {
    let ran = 0
    const h = setup([call("todo", { todos: [] })], [tool("todo", () => { ran++; return "no plan" })])
    const result = await h.run()
    expect(result).toMatchObject({ verdict: "loop", steps: 5 })
    expect(ran).toBe(2)
    const [first, second, ...rest] = h.results()
    expect(first).toBe("no plan")
    expect(second).toBe("no plan\n\n(You made this same call before, and the result is the same. Use it, or change the call.)")
    expect(rest).toHaveLength(3)
    for (const output of rest) expect(output).toContain("Not run: you have made this exact call before")
    expect(h.recoveries()).toEqual(["repeat 1/4", "repeat 2/4", "repeat 3/4", "repeat 4/4"])
    expect(findUnpairedToolCalls(toLLMMessages(h.history(), { model: MODEL }))).toEqual([])
  })

  test("★ a command is run every time and its result compared; only ten times the same, with nothing in between, is a loop", async () => {
    for (const [name, args] of [["bash", { command: "make" }], ["mcp_ci_status", { run: 7 }]] as const) {
      let ran = 0
      const h = setup([call(name, args)], [tool(name, () => { ran++; return "make: *** no rule" })])
      expect(await h.run()).toMatchObject({ verdict: "loop", steps: 10 })
      expect(ran).toBe(10)
      expect(h.results()[0]).toBe("make: *** no rule")
      for (const output of h.results().slice(1)) expect(output).toBe("make: *** no rule\n\n(You made this same call before, and the result is the same. If you are waiting for something, sleep before you look again; if not, use the result, or change the call.)")
      expect(h.recoveries()).toEqual(["repeat 1/4"])
    }
  })

  test("★ looking at a build until it is done: the change is seen, whenever it comes", async () => {
    const states = [...Array.from({ length: 6 }, () => "build pending"), "build success"]
    for (const command of ["gh pr checks 12", "sleep 60; gh pr checks 12"]) {
      let at = 0
      const h = setup([(request) => {
        const last = request.messages.at(-1)!
        return last.role === "tool" && last.content.at(-1)!.output.includes("success") ? { text: "CI is green" } : call("bash", { command })
      }], [tool("bash", () => states[Math.min(at++, states.length - 1)]!)])
      expect(await h.run()).toMatchObject({ verdict: "answered", steps: 8 })
      if (command.startsWith("sleep")) expect(h.results().join()).not.toContain("same call before")
    }
  })

  test("★ who waits between two looks isn't going in circles, however long it takes", async () => {
    const sleeps = setup([...Array.from({ length: 60 }, (_, i) => call("bash", { command: i % 2 ? "sleep 30" : "curl -s localhost:80/health" })), { text: "it never came up" }], [tool("bash", () => "")])
    expect((await sleeps.run()).verdict).toBe("answered")
    expect(sleeps.recoveries()).toEqual([])
    let clock = 0
    const guard = new RepeatGuard(undefined, () => clock), look = guard.wrap(tool("mcp_deploy_status", () => "running"))
    const ask = async (after: number) => { clock += after; return (await look.execute({}, { callID: "1", abortSignal: new AbortController().signal } as ToolContext)).output }
    for (let i = 0; i < 30; i++) expect(await ask(60_000)).toBe("running")
    expect(await ask(3_000)).toContain("same call before")
    expect(guard.looped).toBe(false)
  })

  test("two commands in turns, whose results do change, are left alone", async () => {
    let ran = 0
    const h = setup([...Array.from({ length: 20 }, (_, i) => call("bash", { command: i % 2 ? "gh pr checks 1" : "gh pr checks 2" })), { text: "ok" }], [tool("bash", () => `step ${ran++}`)])
    expect((await h.run()).verdict).toBe("answered")
    expect(ran).toBe(20)
  })

  test("a call that fails the same way counts, and the order of its arguments doesn't matter", async () => {
    let ran = 0
    const h = setup([
      call("mcp_db", { table: "a", where: { x: 1, y: 2 } }), call("mcp_db", { where: { y: 2, x: 1 }, table: "a" }), { text: "no such table" },
    ], [tool("mcp_db", () => { ran++; throw new Error("no such table: a") })])
    expect((await h.run()).verdict).toBe("answered")
    expect(ran).toBe(2)
    expect(h.results()[1]).toContain("no such table: a\n\n(You made this same call before")
  })

  test("times in the output don't make it another result", async () => {
    let ran = 0
    const h = setup([call("bash", { command: "bun test" }), call("bash", { command: "bun test" }), { text: "ok" }], [tool("bash", () => `1 fail\nRan 3 tests [${++ran * 17}.${ran}ms]`)])
    await h.run()
    expect(h.results()[1]).toContain("(You made this same call before")
  })

  test("★ tests run again behind an edit, or behind another command that changes something, aren't a repeat", async () => {
    for (const [name, args] of [["edit", { filePath: "a.ts" }], ["bash", { command: "sed -i s/a/b/ a.ts" }]] as const) {
      let ran = 0
      const h = setup([
        call("bash", { command: "make" }), call(name, args), call("bash", { command: "make" }),
        call(name, { ...args, more: 1 }), call("bash", { command: "make" }), { text: "fixed" },
      ], [tool("bash", (input) => { if (input.command === "make") ran++; return "1 fail" }), tool("edit", () => "Edited")])
      expect((await h.run()).verdict).toBe("answered")
      expect(ran).toBe(3)
      expect(h.recoveries()).toEqual([])
    }
  })

  test("a look is taken once more before it is refused: the file may have changed", async () => {
    const texts = ["one", "one", "two", "two", "two"]
    const h = setup([...texts.map(() => call("read", { filePath: "a" })), { text: "ok" }], [tool("read", () => texts.shift()!)])
    expect((await h.run()).verdict).toBe("answered")
    const results = h.results()
    expect(results.slice(0, 4).map((output) => output.split("\n")[0])).toEqual(["one", "one", "two", "two"])
    expect(results[2]).toBe("two")
    expect(results[4]).toContain("Not run:")
    expect(texts).toEqual([])
  })

  test("waiting for a job may be asked for again and again", async () => {
    const h = setup([...Array.from({ length: 7 }, () => call("job", { id: "1" })), { text: "over" }], [tool("job", () => "still running")])
    expect((await h.run()).verdict).toBe("answered")
    expect(h.recoveries()).toEqual([])
  })

  test("★ two calls in turns, changing nothing: told once, and the second time it is over", async () => {
    let ran = 0
    const looks = [tool("read", () => `v${ran++}`), tool("grep", () => `m${ran++}`)]
    const h = setup(Array.from({ length: 20 }, (_, i) => call(i % 2 ? "grep" : "read", { filePath: "a" })), looks)
    expect(await h.run()).toMatchObject({ verdict: "loop", steps: 16 })
    expect(h.results()[7]).toContain("Not run: your last calls went back and forth between the same two")
  })

  test("twice in one reply: it runs once, and both get the result", async () => {
    let ran = 0
    const h = setup([{ calls: [{ tool: "bash", args: { command: "ls" } }, { tool: "bash", args: { command: "ls" } }] }, { text: "ok" }], [tool("bash", async () => { ran++; await Bun.sleep(5); return "a.ts" })])
    await h.run()
    expect(ran).toBe(1)
    expect(h.results()[0]).toBe("a.ts")
    expect(h.results()[1]).toStartWith("a.ts\n\n(You made")
  })

  test("★ a result that was cleared may be asked for again", async () => {
    const guard = new RepeatGuard(), look = guard.wrap(tool("recall", () => "PAGE"))
    const ask = async (callID: string) => (await look.execute({ url: "u" }, { callID, abortSignal: new AbortController().signal } as ToolContext)).output
    expect(await ask("1")).toBe("PAGE")
    expect(await ask("2")).toContain("same call before")
    guard.forget(new Set(["2"]))
    await expect(ask("3")).rejects.toThrow("Not run")
    guard.forget(new Set())
    expect(await ask("4")).toBe("PAGE")
  })

  test("★ and so may one that was cleared in the middle of the turn", async () => {
    let ran = 0
    const h = setup([call("bash", { command: "make" }), { ...call("bash", { command: "make" }), prompt: 25_000 }, call("bash", { command: "make" }), { text: "ok" }], [tool("bash", () => { ran++; return "1 fail" })], ({ store, sessionID }) => ({
      relieve: async () => {
        for (const entry of store.listAll(sessionID)) for (const part of entry.parts) if (part.type === "tool") store.upsertPart({ ...part, cleared: { at: 1, text: "[Removed]" } })
        return "freed"
      },
    }))
    expect((await h.run()).verdict).toBe("answered")
    expect(ran).toBe(3)
    expect(h.results()).toEqual(["[Removed]", "[Removed]", "1 fail"])
  })

  test("what the user stopped is no repeat", async () => {
    const stopped = new AbortController(), guard = new RepeatGuard()
    const def = guard.wrap(tool("bash", () => { stopped.abort(); throw new Error("aborted") }))
    for (let i = 0; i < 4; i++) await expect(def.execute({ command: "x" }, { callID: "1", abortSignal: stopped.signal } as ToolContext)).rejects.toThrow("aborted")
  })
})

// ─────────────────────────────────────────────── A call written as text

const written = (name: string, input: unknown = {}): string => `<tool_call>\n${JSON.stringify({ name, arguments: input })}\n</tool_call>`

describe("a tool call written as text", () => {
  test("★ nothing else in the reply: it runs, and is asked for permission like any other", async () => {
    const asked: string[] = []
    const bash = tool("bash", async (args, ctx) => { await ctx.ask({ permission: "bash", patterns: [args.command], metadata: {} }); return `ran ${args.command}` })
    const h = setup([{ text: `${written("bash", { command: "ls" })}\n${written("bash", { command: "pwd" })}` }, { text: "two files" }], [bash], {
      makeToolContext: (one) => ({
        cwd: "/tmp", root: "/tmp", sessionID: "s", ...one, onProgress: () => {}, metadata: () => {},
        ask: async (request) => { asked.push(...request.patterns); if (asked.length > 1) throw new Error("the user said no") },
      }),
    })
    expect(await h.run()).toMatchObject({ verdict: "answered", steps: 2 })
    expect(asked).toEqual(["ls", "pwd"])
    expect(h.results()).toEqual(["ran ls", expect.stringContaining("the user said no")])
    // The only form of an id that every chat template takes
    for (const { callID } of h.requests[1]!.messages.flatMap((message) => message.role === "tool" ? message.content : [])) expect(callID).toMatch(/^[A-Za-z0-9]{9}$/)
    // Only the call is left: its own mistake in the history would be an example to follow
    expect(JSON.stringify(h.requests[1]!.messages)).not.toContain("<tool_call>")
    expect(h.recoveries()).toEqual([])
  })

  test("one for a tool behind more_tools goes the way a call by its own name goes", async () => {
    const web = tool("webfetch", (args) => `page ${args.url}`)
    const more = moreTools({ declared: [], deferred: [web], builtin: new Set(["webfetch"]), profile: "compact", ownSkills: [] })
    const h = setup([{ text: written("webfetch", { url: "https://a" }) }, { text: "ok" }], [tool("bash", () => ""), more])
    expect(await h.run()).toMatchObject({ verdict: "answered", steps: 2 })
    expect(h.results()).toEqual(["page https://a"])
    // Between other words it is still a call that must not run
    const quoted = setup([{ text: `It says ${written("webfetch", { url: "https://a" })}` }, { text: "ok" }], [tool("bash", () => ""), more])
    await quoted.run()
    expect(quoted.notes()).toEqual([LEAKED_NOTE])
  })

  test("★ between other words it isn't run: the text may quote a file. Asked for twice, then the turn ends as what it is", async () => {
    let ran = 0
    const h = setup([{ text: `The README says ${written("bash", { command: "git push --force" })}` }], [tool("bash", () => String(ran++))])
    expect(await h.run()).toMatchObject({ verdict: "leaked-tool-call", steps: 3 })
    expect(ran).toBe(0)
    expect(h.notes()).toEqual([LEAKED_NOTE, LEAKED_NOTE])
    expect(h.recoveries()).toEqual(["leaked-call 1/2", "leaked-call 2/2"])
  })

  test("in the thinking it isn't run either, and an answer behind it is an answer", async () => {
    let ran = 0
    const bash = tool("bash", () => String(ran++))
    const only = setup([{ thinking: `so I call ${written("bash")}` }, { text: "ok" }], [bash])
    expect((await only.run()).verdict).toBe("answered")
    expect(only.notes()).toEqual([LEAKED_NOTE])
    const both = setup([{ thinking: written("bash"), text: "All is well." }], [bash])
    expect(await both.run()).toMatchObject({ verdict: "answered", steps: 1 })
    expect(ran).toBe(0)
  })

  test("a large model may show the markup in a code block; from a small one it is meant", async () => {
    const reply = { text: `Qwen writes a call like this:\n\n\`\`\`\n${written("bash", { command: "ls" })}\n\`\`\`\n` }
    const large = setup([reply], [tool("bash", () => "")])
    expect(await large.run()).toMatchObject({ verdict: "answered", steps: 1 })
    const small = setup([reply], [tool("bash", () => "")], {}, { ...INFO, profile: "compact" })
    expect((await small.run()).verdict).toBe("leaked-tool-call")
  })

  test("arguments the tool doesn't take, and a reply that was cut off: asked for again", async () => {
    let ran = 0
    const strict: ToolDef<any> = { ...tool("bash", () => String(ran++)), parameters: z.object({ command: z.string() }) }
    for (const reply of [{ text: written("bash", { description: "list" }) }, { text: written("bash", { command: "ls" }), finish: "length" }]) {
      const h = setup([reply, { text: "ok" }], [strict])
      await h.run()
      expect(h.notes()).toEqual([LEAKED_NOTE])
    }
    expect(ran).toBe(0)
  })
})

// ─────────────────────────────────────────────── No answer

test("★ an empty reply is asked for again twice, then the turn ends as empty", async () => {
  for (const reply of [{}, { thinking: "The user wants me to" }]) {
    const h = setup([reply])
    expect(await h.run()).toMatchObject({ verdict: "empty", steps: 3 })
    expect(h.notes()).toEqual([EMPTY_NOTE, EMPTY_NOTE])
    expect(isSettled(h.history())).toBe(true)
  }
  const once = setup([call("bash"), {}, { text: "the answer" }], [tool("bash", () => "x")])
  expect(await once.run()).toMatchObject({ verdict: "answered", steps: 3 })
})

test("limits are counted in a row: a step that got somewhere starts them over", async () => {
  let n = 0
  const work = (): Reply => call("bash", { command: ++n })
  const h = setup([{}, {}, work, {}, {}, work, {}, {}, { text: "done" }], [tool("bash", (args) => `${args.command}`)])
  expect(await h.run()).toMatchObject({ verdict: "answered", steps: 9 })
})

test("a provider's refusal isn't asked for again", async () => {
  const h = setup([{ finish: "content-filter", late: new Error("The provider refused this request.") }])
  expect(await h.run()).toMatchObject({ verdict: "error", steps: 1 })
})

// ─────────────────────────────────────────────── Cut off by the output limit

test("★ an answer cut off goes on where it stopped, twice; whoever reads the answer gets all of it", async () => {
  const cut = (text: string): Reply => ({ text, finish: "length" })
  const h = setup([cut("The first part, "), cut("the second, "), { text: "and the end." }])
  expect(await h.run()).toMatchObject({ verdict: "answered", steps: 3 })
  expect(h.notes()).toEqual([truncatedNote(false), truncatedNote(true)])
  expect(h.notes()[1]).toContain("Be brief.")
  expect(answerText(h.history())).toBe("The first part, the second, and the end.")
  const never = setup([cut("more ")])
  expect(await never.run()).toMatchObject({ verdict: "truncated", steps: 3 })
  expect(answerText(never.history())).toBe("more more more")
})

test("★ a call cut off says so and why, its neighbour that it only has to be sent again; three times, then it is over", async () => {
  let ran = 0
  const h = setup([{
    calls: [{ tool: "bash", args: { command: "ls" } }, { tool: "write", half: `{"filePath":"a.html","content":"${"x".repeat(5_000)}` }], finish: "length",
  }], [tool("bash", () => String(ran++)), tool("write", () => String(ran++))])
  expect(await h.run()).toMatchObject({ verdict: "truncated", steps: 4 })
  expect(ran).toBe(0)
  const [sibling, cut] = h.results()
  expect(sibling).toContain("bash did not run, because the reply it was part of was cut off. Send it again.")
  expect(cut).toContain("write did not run and nothing changed: the call was cut off after about 5032 characters, because it was too long. Make it smaller. Create the file with the first part")
  // Half a file sent back would fill the window with what never happened
  expect(JSON.stringify(h.requests[1]!.messages)).not.toContain("xxxxx")
  expect(h.recoveries()).toEqual(["cut-call 1/3", "cut-call 2/3", "cut-call 3/3"])
})

test("★ calls that never run, for a reason nobody knows yet, end the turn after a few and not after a hundred", async () => {
  let ran = 0
  const h = setup([{ ...call("bash", { command: "ls" }), finish: "some_new_word" }], [tool("bash", () => String(ran++))])
  expect(await h.run()).toMatchObject({ verdict: "truncated", steps: 4 })
  expect(ran).toBe(0)
  expect(h.results()[0]).toBe('This call did not run. Nothing changed. The reply had ended with "some_new_word".')
})

// ─────────────────────────────────────────────── Calls that are never valid

describe("a call that is turned down before it runs", () => {
  const wrong = (tool: string): NonNullable<Reply["calls"]>[number] => ({ tool, half: "{}" })

  // Only the step limit ended this: a hundred requests, each with the same mistake in it
  test("★ again and again: told from the third on, over at the fifth, whatever is wrong with it", async () => {
    let ran = 0
    const h = setup([{ calls: [wrong("edit")] }], [tool("edit", () => String(ran++))])
    expect(await h.run()).toMatchObject({ verdict: "loop", steps: 5 })
    expect(ran).toBe(0)
    expect(h.recoveries()).toEqual(["invalid-call 1/4", "invalid-call 2/4", "invalid-call 3/4", "invalid-call 4/4"])
    expect(h.notes()).toEqual([invalidAgain("edit", 3), invalidAgain("edit", 4)])
    expect(h.notes()[0]).toContain("Your last 3 calls of edit did not run.")
    expect(findUnpairedToolCalls(toLLMMessages(h.history(), { model: MODEL }))).toEqual([])
  })

  test("★ a look in between is no progress with it", async () => {
    let at = 0
    const h = setup([() => (at++ % 2 ? call("read", { filePath: `f${at}` }) : { calls: [wrong("edit")] })], [tool("edit", () => "ok"), tool("read", (args) => args.filePath)])
    expect(await h.run()).toMatchObject({ verdict: "loop", steps: 9 })
  })

  test("★ put right on the second try, as often as it happens, it is work", async () => {
    const h = setup([...Array.from({ length: 24 }, (_, i): Reply => (i % 2 ? call("edit", { filePath: `f${i}` }) : { calls: [wrong("edit")] })), { text: "done" }], [tool("edit", (args) => args.filePath)])
    expect(await h.run()).toMatchObject({ verdict: "answered", steps: 25 })
    expect(h.recoveries()).toEqual([])
    // The same in one reply: one of the two ran
    const both = setup([...Array.from({ length: 8 }, (_, i): Reply => ({ calls: [wrong("edit"), { tool: "edit", args: { filePath: `f${i}` } }] })), { text: "done" }], [tool("edit", (args) => args.filePath)])
    expect((await both.run()).verdict).toBe("answered")
  })
})

test("★ the same over the wire: five requests, a line that says why, and an exit code for the script", async () => {
  const server = modelServer({ chat: (body) => body.tools?.length ? [wireCall("read", { file: 7 }), finish("tool_calls")] : [text("title"), finish()] }), space = workspace(server)
  try {
    const { exit, stdout, stderr } = await space.run(["-p", "go"])
    expect([exit, stdout]).toEqual([1, ""])
    expect(stderr).toContain("stopped: the model kept making the same calls, or invalid ones")
    expect(server.bodies.filter((body) => body.tools?.length)).toHaveLength(5)
  } finally {
    space.remove()
    server.stop()
  }
}, 30_000)

// ─────────────────────────────────────────────── Thinking without an end

describe("thinking without an end", () => {
  const circle = "But wait, the user may have meant the other file. Let me think about which one it could be. ".repeat(7)

  test("★ stopped while it streams, asked once more without thinking, and no trace of it left", async () => {
    const h = setup([{ thinking: circle.repeat(40), text: "never" }, { text: "the answer" }])
    expect(await h.run({ thinking: true })).toMatchObject({ verdict: "answered", steps: 1 })
    expect(h.requests.map((request) => request.thinking)).toEqual([true, false])
    expect(answerText(h.history())).toBe("the answer")
    expect(h.history()).toHaveLength(2)
    expect(h.requests[1]!.messages).toEqual(h.requests[0]!.messages)
    expect(h.events.flatMap((event) => event.type === "message.end" ? [event.message.finish] : [])).toEqual(["discarded", "stop"])
  })

  test("twice in one turn, and it stays off for the rest of it", async () => {
    const endless: Reply = { thinking: circle.repeat(10) }
    const h = setup([endless, call("bash", { command: 1 }), endless, call("bash", { command: 2 }), { text: "done" }], [tool("bash", (args) => `${args.command}`)])
    expect(await h.run({ thinking: true })).toMatchObject({ verdict: "answered", steps: 3 })
    expect(h.requests.map((request) => request.thinking)).toEqual([true, false, true, false, false])
  })

  test("the output limit in the middle of thinking is the same slip, and comes to an end as well", async () => {
    const h = setup([{ thinking: "Hmm. ", finish: "length" }])
    expect((await h.run()).verdict).toBe("truncated")
    expect(h.recoveries()[0]).toBe("thinking 1/1")
    expect(h.requests.length).toBeLessThanOrEqual(6)
  })

  test("where the window is small, thinking may not take the whole reply", async () => {
    const long = Array.from({ length: 6_000 }, (_, i) => `word${i}`).join(" ")
    const h = setup([{ thinking: long, text: "late" }, { text: "short" }])
    await h.run()
    expect(answerText(h.history())).toBe("short")
    // Whoever turned it on gets it
    const asked = setup([{ thinking: long, text: "late" }, { text: "short" }])
    await asked.run({ thinking: true })
    expect(answerText(asked.history())).toBe("late")
  })

  test("a long answer that isn't a circle is left alone", () => {
    const watch = new EndlessWatch()
    let stopped = false
    for (let i = 0; i < 3_000 && !stopped; i++) stopped = watch.add("text", `| row ${i} | the same words in every row | ${i * 7} |\n`)
    expect(stopped).toBe(false)
    const circling = new EndlessWatch()
    let sent = 0
    while (!circling.add("text", circle.slice(sent % circle.length, (sent % circle.length) + 50)) && sent < 20_000) sent += 50
    expect(sent).toBeLessThan(3_000)
  })
})

// ─────────────────────────────────────────────── The connection broke, and the reply began again

test("★ what came before a restart is gone, and doesn't count as said twice", async () => {
  const long = "The same sentence, sent again because the connection broke in the middle of it. ".repeat(9)
  const h = setup([{ again: [long, long, long], text: long }])
  expect(await h.run()).toMatchObject({ verdict: "answered", steps: 1 })
  expect(answerText(h.history())).toBe(long.trim())
  expect(h.recoveries()).toEqual([])
})

// ─────────────────────────────────────────────── The step limit

test("★ a call made although no step is left doesn't run, and says so", async () => {
  let ran = 0
  const h = setup([call("bash", { command: "ls" })], [tool("bash", () => String(ran++))])
  expect(await h.run({ maxSteps: 1 })).toMatchObject({ verdict: "step-limit", steps: 1 })
  expect(ran).toBe(0)
  expect(h.results()).toEqual([expect.stringContaining(NO_STEPS_LEFT)])
})

// ─────────────────────────────────────────────── Refused as too long

describe("the server refuses the request as too long", () => {
  const refused = (promptTokens?: number, contextTokens?: number): Reply => ({ error: new ContextOverflowError("too long", { ...(promptTokens ? { promptTokens } : {}), ...(contextTokens ? { contextTokens } : {}) }) })

  test("★ room is made with the sizes it named, and the request is sent once more", async () => {
    const asked: unknown[] = []
    const h = setup([refused(9_000, 8_192), { text: "done" }], [], {
      relieve: async ({ reason, promptTokens, window }) => { asked.push({ reason, promptTokens, window }); return "freed" },
    })
    expect(await h.run()).toMatchObject({ verdict: "answered", steps: 1 })
    expect(asked).toEqual([{ reason: "overflow", promptTokens: 9_000, window: 8_192 }])
    // The attempt leaves no trace
    expect(h.history()).toHaveLength(2)
  })

  test("★ never twice for nothing: refused again, or nothing left to take away, is the end", async () => {
    const again = setup([refused(9_000, 8_192)], [], { relieve: async () => "freed" })
    const result = await again.run()
    expect(result).toMatchObject({ verdict: "context-too-small" })
    expect(again.requests).toHaveLength(2)
    expect(result.error?.message).toContain("9000")
    expect(result.error?.message).toContain("8192")
    expect(isSettled(again.history())).toBe(true)
    const nothing = setup([refused(9_000, 8_192)], [], { relieve: async () => "nothing" })
    expect((await nothing.run()).verdict).toBe("context-too-small")
    expect(nothing.requests).toHaveLength(1)
    // Two equal numbers, or a smaller first one, would contradict what they explain
    for (const refusal of [refused(), refused(undefined, 32_768), refused(20_000, 32_768)]) {
      expect((await setup([refusal], [], { relieve: async () => "nothing" }).run()).error?.message).toMatch(/^This server refuses the request of about \d+ tokens as too long\. Start the server/)
    }
  })

  test("★ too long by the estimate alone is still sent: only the server knows. Except to Ollama, which would drop the start", async () => {
    const text = "字".repeat(50_000)
    const h = setup([{ text: "read it" }], [], { relieve: async () => "nothing" })
    expect(await h.run({ text })).toMatchObject({ verdict: "answered", steps: 1 })
    const ollama = setup([{ text: "read half of it" }], [], { relieve: async () => "nothing" }, { ...INFO, server: "ollama" })
    expect(await ollama.run({ text })).toMatchObject({ verdict: "context-too-small", steps: 0 })
  })

  test("★ the server's count corrects the estimate", async () => {
    const asked: number[] = []
    const relieve = async ({ promptTokens }: { promptTokens: number }) => { asked.push(promptTokens); return "nothing" as const }
    const text = "word ".repeat(16_000)
    await setup([{ text: "ok" }], [], { relieve }, { ...INFO, tokenRatio: 0.7 }).run({ text })
    expect(asked).toEqual([])
    await setup([{ text: "ok" }], [], { relieve }, { ...INFO, tokenRatio: 1.2 }).run({ text })
    expect(asked[0]).toBeGreaterThan(26_000)
  })

  test("★ a turn that ended because the window is too small has the server asked again before the next one", async () => {
    let context = 8_192, asked = 0
    const h = setup([(request) => request.messages.length < 3 && context < 10_000 ? refused(9_000, context) : { text: "done" }], [], {
      info: () => ({ ...INFO, limit: { context, output: 4_096 } }), relieve: async () => "nothing",
      ready: async (outgrown) => { if (outgrown) { asked++; context = 65_536 } return undefined },
    })
    expect((await h.run()).verdict).toBe("context-too-small")
    expect(asked).toBe(0)
    expect((await h.run()).verdict).toBe("answered")
    expect((await h.run()).verdict).toBe("answered")
    expect(asked).toBe(1)
  })

  test("★ what a refusal without numbers let us guess holds for that turn only", async () => {
    const windows: unknown[] = []
    const big = { prompt: 21_000, ...call("bash", { command: "a" }) }
    const h = setup([refused(), { text: "ok" }, big, { text: "ok" }], [tool("bash", () => "x".repeat(9_000))], {
      relieve: async ({ window }) => { windows.push(window); return "freed" },
    })
    await h.run({ text: "word ".repeat(8_000) })
    await h.run()
    expect(windows[0]).toBeLessThan(12_000)
    expect(windows.at(-1)).toBeUndefined()
  })

  test("★ a guessed window folds no session that was there before, nor one the server took", async () => {
    const guess: ModelInfo = { ...INFO, limitSource: "default" }
    const asked: string[] = []
    const relieve = async ({ reason }: { reason: string }) => { asked.push(reason); return "freed" as const }
    const long = setup([{ ...call("bash", { command: "a" }), prompt: 190_000 }, { ...call("bash", { command: "b" }), prompt: 191_000 }, { text: "still here", prompt: 192_000 }], [tool("bash", () => "ok")], { relieve }, guess)
    await long.run({ text: "word ".repeat(150_000) })
    expect(asked).toEqual([])
    // Refused, it is made shorter, and from there on it is a small window like any other
    await setup([refused(190_000, 32_768), { text: "ok" }], [], { relieve }, guess).run({ text: "word ".repeat(150_000) })
    expect(asked).toEqual(["overflow"])
    // One that grew into it here is kept below the line, as with a window the server told
    await setup([{ ...call("bash", { command: "a" }), prompt: 25_000 }, { text: "ok" }], [tool("bash", () => "ok")], { relieve }, guess).run()
    expect(asked).toEqual(["overflow", "pressure"])
  })

  // Ollama drops what doesn't fit without a word; what it has loaded shows only behind the reply
  test("★ noticed behind a reply whose calls ran, those stay with their results", async () => {
    let ran = 0
    const h = setup([{ ...call("bash", { command: "git push" }), late: new ContextOverflowError("dropped", { promptTokens: 9_000, contextTokens: 8_192 }) }, { text: "pushed" }], [tool("bash", () => { ran++; return "To origin" })], { relieve: async () => "freed" })
    expect(await h.run()).toMatchObject({ verdict: "answered", steps: 2 })
    expect(ran).toBe(1)
    expect(JSON.stringify(h.requests[1]!.messages)).toContain("To origin")
    expect(h.events.filter((event) => event.type === "error")).toEqual([])
    expect(h.history().map((entry) => entry.info.role === "assistant" ? entry.info.finish : "")).toEqual(["", "tool-calls", "stop"])
  })

  test("each request of a turn may be shortened once", async () => {
    const h = setup([refused(), call("bash", { command: 1 }), refused(), call("bash", { command: 2 }), refused(), { text: "done" }], [tool("bash", (args) => `${args.command}`)], { relieve: async () => "freed" })
    expect(await h.run()).toMatchObject({ verdict: "answered", steps: 3 })
  })

  test("the user makes room themselves: the error says how", async () => {
    const h = setup([refused(9_000, 8_192)], [], { relieve: async () => "off" })
    const result = await h.run()
    expect(result.verdict).toBe("error")
    expect(result.error?.message).toContain("/compact")
  })
})
