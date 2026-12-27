/**
 * Each request begins with the one before it, byte for byte.
 *
 * A server with a prompt cache then reads only what is new. One changed character near the
 * start makes it read everything again: minutes on a local model, full price on a hosted one.
 * Nothing fails when that happens, so it has to be measured, on the wire.
 */
import { afterEach, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { appendUserMessage } from "../src/agent/user-message.ts"
import { stubServer, type StubReply, type StubServer } from "./helpers/cli.ts"
import { hostBench, type HostBench } from "./helpers/host.ts"
import { scripted, tool, type Reply } from "./helpers/scripted.ts"

let server: StubServer | undefined, bench: HostBench | undefined
afterEach(async () => { await bench?.close(); await server?.stop(); server = bench = undefined })

/** How many messages of `before` stand unchanged at the start of `after` */
function shared(before: any[], after: any[]): number {
  const at = before.findIndex((message, index) => JSON.stringify(message) !== JSON.stringify(after[index]))
  return at < 0 ? before.length : at
}

test("★ through two turns, a report, slips, a refused call and the step limit", async () => {
  const replies: StubReply[] = [
    { tools: [{ name: "read", args: { filePath: "a.txt" } }] },
    {},
    { tools: [{ name: "read", args: { filePath: "a.txt" } }, { name: "read", args: { filePath: "missing.txt" } }] },
    { text: "The file says", finish: "length" },
    { text: " A." },
    // the second turn
    { tools: [{ name: "glob", args: { pattern: "*.txt" } }] },
    { tools: [{ name: "write", args: { filePath: "/etc/nope", content: "x" } }] },
  ]
  let served = 0
  server = stubServer((_, index) => replies[served++] ?? { tools: [{ name: "read", args: { filePath: `no${index}.txt` } }] })
  bench = hostBench(server)
  writeFileSync(join(bench.root, "a.txt"), "A\n")
  const host = await bench.open({ maxTurns: 6 })
  expect((await host.runTurn({ text: "What does a.txt say?" })).verdict).toBe("answered")
  // A report that came in between two turns
  appendUserMessage(host.store, { sessionID: host.session.id, text: "<alfa-note>a report</alfa-note>", synthetic: true }, { emit: () => {} } as never)
  expect((await host.runTurn({ text: "And the others?" })).verdict).toBe("step-limit")

  const requests = server.requests
  expect(requests).toHaveLength(11)
  for (let i = 1; i < requests.length; i++) {
    expect({ request: i, shared: shared(requests[i - 1].messages, requests[i].messages) }).toEqual({ request: i, shared: requests[i - 1].messages.length })
    // Everything beside the messages, too. How a request says that no tool may be called is up to llm/stream.ts
    const { messages: _a, tool_choice: _b, tools: before, ...rest } = requests[i - 1], { messages: _c, tool_choice: _d, tools, ...now } = requests[i]
    expect(JSON.stringify(now)).toBe(JSON.stringify(rest))
    if (i < requests.length - 1) expect(JSON.stringify(tools)).toBe(JSON.stringify(before))
  }
})

test("★ the last step and every note leave system prompt and tool list as they were, whatever became of their source", async () => {
  let asked = 0
  const replies: Reply[] = [{ calls: [{ tool: "a", args: { n: 1 } }] }, {}, { text: "cut", finish: "length" }, { calls: [{ tool: "a", args: { n: 2 } }] }, { text: "over" }]
  const h = scripted(replies, [], {
    tools: () => [tool("a", (args) => `${args.n}`), ...(asked++ > 0 ? [tool("late", () => "")] : [])],
    system: () => [`SYSTEM ${asked}`],
  })
  await h.run({ maxSteps: 5 })
  expect(h.requests).toHaveLength(5)
  for (const [i, request] of h.requests.entries()) {
    expect(request.system).toEqual(h.requests[0]!.system)
    expect(request.tools.map((one) => one.id)).toEqual(["a"])
    if (i > 0) expect(shared(h.requests[i - 1]!.messages, request.messages)).toBe(h.requests[i - 1]!.messages.length)
  }
  h.store.close()
})
