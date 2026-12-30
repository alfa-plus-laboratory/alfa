/** The command line of runs without a terminal: what may go to stdout, and what stops a run */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { hostOp, isTitle, lastText, scripted, STREAM, type Wire } from "./helpers/driver.ts"

// Every test starts processes, and the machine may be busy
setDefaultTimeout(40_000)

const conversations = (requests: any[]): any[] => requests.filter((body) => !isTitle(body))

test("a wrong command line sends nothing anywhere, whatever is piped in", async () => {
  const { server, bench } = scripted(() => ({ text: "Never." })), id = crypto.randomUUID()
  const secret = '{"provider":{"api_key":"sk-piped-in-by-a-host"}}\n'
  for (const [args, why] of [
    [["hots", "probe"], 'Unknown command "hots"'],
    [["hello there"], 'Unknown command "hello there"'],
    [["-p", "hi", "there"], 'Unknown command "there"'],
    [[...STREAM, "now"], 'Unknown command "now"'],
    [["--output-format", "xml", "-p", "hi"], "text, json, stream-json"],
    [["--input-format", "stream-json"], "--output-format stream-json"],
    [[...STREAM, "-p", "hi"], "not from -p"],
    [["--session-id", "mine", "-p", "hi"], "must be a UUID"],
    [["--fork-session", "-p", "hi"], "--resume <id> or --continue"],
    [["--resume", "-p", "hi"], "--resume needs a session id"],
    [["--resume", "", "-p", "hi"], "--resume needs a session id"],
    [["--resume", ...STREAM], "--resume needs a session id"],
    [["--resume"], "--resume needs a session id"],
    [["--session-id", id, "--resume", id, "-p", "hi"], "--fork-session"],
    [["--max-turns", "0", "-p", "hi"], "positive number"],
    [["--permission-mode", "yolo", "-p", "hi"], "Unknown permission mode"],
  ] as Array<[string[], string]>) {
    const { exit, stdout, stderr } = await bench.run(args, { stdin: secret })
    expect({ args, exit, stdout }).toEqual({ args, exit: 2, stdout: "" })
    expect(stderr).toContain(why)
  }
  expect(server.requests).toEqual([])
})

test("--version is the number alone, and --help names what hosts look for", async () => {
  const { bench } = scripted(() => ({}))
  expect((await bench.run(["--version"])).stdout).toMatch(/^\d+\.\d+\.\d+\n$/)
  const { stdout } = await bench.run(["--help"])
  for (const word of ["stream-json", "--resume", "--session-id", "--append-system-prompt", "--max-turns", "--endpoint-stdin", "host <op>"]) expect(stdout).toContain(word)
})

test("★ a rule of the user that could never apply stops the start, with the way to write it", async () => {
  for (const [permissions, why] of [[{ deny: ["Read(/etc/passwd)"] }, "Read(//etc/passwd)"], [{ deny: ["Bash(a && b)"] }, "one command at a time"]] as const) {
    const { server, bench } = scripted(() => ({ text: "Never." }), { permissions })
    expect(await bench.run(["-p", "hi"])).toMatchObject({ exit: 1, stdout: "", stderr: expect.stringContaining(why) })
    expect(server.requests).toEqual([])
  }
})

describe("-p", () => {
  const twoSteps = (_body: any, turn: number) => turn % 2 === 0
    ? { text: "Let me look.", tools: [{ name: "bash", args: { command: "echo seen" } }] }
    : { reasoning: "It said seen.", text: "It prints **seen**." }

  test("text: the answer on stdout, the way there on stderr", async () => {
    const { bench } = scripted(twoSteps, { permission: "auto", classifier: { enabled: false } })
    const { exit, stdout, stderr } = await bench.run(["-p", "Look"])
    expect({ exit, stdout }).toEqual({ exit: 0, stdout: "It prints **seen**.\n" })
    expect(stderr).toContain("Let me look.")
    expect(stderr).toContain("echo seen")
  })

  test("an answer that was cut off and went on is printed whole", async () => {
    const { bench } = scripted((_body, turn) => turn === 0 ? { text: "The first half, ", finish: "length" } : { text: "and the second." })
    expect(await bench.run(["-p", "go"])).toMatchObject({ exit: 0, stdout: "The first half, and the second.\n" })
  })

  test("piped text follows the prompt, and can be the whole prompt", async () => {
    const { server, bench } = scripted(() => ({ text: "ok" }))
    await bench.run(["-p", "Summarize this"], { stdin: "line 1\nline 2\n" })
    await bench.run(["-p"], { stdin: "only this" })
    expect(conversations(server.requests).map(lastText)).toEqual([expect.stringContaining("Summarize this\\n\\nline 1\\nline 2"), expect.stringContaining("only this")])
    const { exit, stderr } = await bench.run(["-p"])
    expect([exit, stderr]).toEqual([2, expect.stringContaining("No prompt")])
  })

  test("json: one result; stream-json: every step, then the result", async () => {
    const { bench } = scripted(twoSteps, { permission: "auto", classifier: { enabled: false } }), id = crypto.randomUUID()
    const one = await bench.run(["-p", "Look", "--output-format", "json", "--session-id", id])
    expect(one.exit).toBe(0)
    expect(JSON.parse(one.stdout)).toMatchObject({ type: "result", subtype: "success", is_error: false, result: "It prints **seen**.", session_id: id, num_turns: 2, usage: { output_tokens: 10 } })
    const all = await bench.run(["-p", "Look", "--output-format", "stream-json"])
    const lines = all.stdout.trim().split("\n").map((line) => JSON.parse(line) as Wire)
    expect(lines[0]).toMatchObject({ type: "system", subtype: "init" })
    expect(lines.filter((line) => line["type"] === "result")).toHaveLength(1)
    expect(lines.at(-1)).toMatchObject({ type: "result", result: "It prints **seen**." })
  })

  test("a failure has an exit code, and in json a result that says so", async () => {
    const { bench } = scripted(() => new Response('{"error":{"message":"Incorrect API key provided"}}', { status: 401 }))
    const text = await bench.run(["-p", "hi"])
    expect({ exit: text.exit, stdout: text.stdout }).toEqual({ exit: 1, stdout: "" })
    expect(text.stderr).toContain("Incorrect API key provided")
    const json = await bench.run(["-p", "hi", "--output-format", "json"])
    expect(json.exit).toBe(1)
    expect(JSON.parse(json.stdout)).toMatchObject({ type: "result", is_error: true, result: expect.stringContaining("Incorrect API key provided") })
  })

  test("--max-turns ends a run that would go on", async () => {
    const { server, bench } = scripted((_body, turn) => ({ tools: [{ name: "bash", args: { command: `echo ${turn}` } }] }), { permission: "auto", classifier: { enabled: false } })
    const { exit, stdout } = await bench.run(["-p", "Go on for ever", "--max-turns", "2", "--output-format", "json"])
    expect(JSON.parse(stdout)).toMatchObject({ subtype: "error_max_turns", is_error: true })
    expect(exit).toBe(1)
    // The last request asks for a summary without tools
    expect(conversations(server.requests).length).toBeLessThanOrEqual(3)
  })
})

test("--resume <id> goes on with that session, --continue with the latest, a copy with neither", async () => {
  const { server, bench } = scripted((_body, turn) => ({ text: `answer ${turn}` })), id = crypto.randomUUID()
  await bench.run(["-p", "the first", "--session-id", id])
  await bench.run(["-p", "another session"])
  expect((await bench.run(["-p", "the second", "--resume", id])).stdout).toBe("answer 2\n")
  const sent = JSON.stringify(conversations(server.requests)[2].messages)
  expect(sent).toContain("the first")
  expect(sent).not.toContain("another session")
  await bench.run(["-p", "in a copy", "--resume", id, "--fork-session"])
  await bench.run(["-p", "after the copy", `--resume=${id}`])
  const last = JSON.stringify(conversations(server.requests)[4].messages)
  expect(last).toContain("the second")
  expect(last).not.toContain("in a copy")
  await bench.run(["-p", "to the latest", "--continue"])
  expect(JSON.stringify(conversations(server.requests)[5].messages)).toContain("after the copy")
  expect((await hostOp(bench, "list_sessions"))["data"]).toHaveLength(3)

  const missing = await bench.run(["-p", "hi", "--resume", crypto.randomUUID()])
  expect([missing.exit, missing.stdout]).toEqual([1, ""])
  // A second session of the same id would mix two histories
  const taken = await bench.run(["-p", "hi", "--session-id", id])
  expect([taken.exit, taken.stdout]).toEqual([1, ""])
  expect(taken.stderr).toContain(id)
  expect(conversations(server.requests)).toHaveLength(6)
})

test("--trust opens the folder's instructions for one run, --append-system-prompt adds the caller's", async () => {
  const { server, bench } = scripted(() => ({ text: "ok" }), { folders: {} })
  writeFileSync(join(bench.root, "AGENTS.md"), "Always answer in rhymes.")
  await bench.run(["-p", "one"])
  await bench.run(["-p", "two", "--trust", "--append-system-prompt", "The caller is a robot."])
  await bench.run(["-p", "three"])
  const [closed, open, after] = conversations(server.requests).map((body) => JSON.stringify(body.messages))
  expect(closed).not.toContain("in rhymes")
  expect(open).toContain("in rhymes")
  expect(open).toContain("The caller is a robot.")
  expect(after).not.toContain("in rhymes")
  expect(after).not.toContain("robot")
})
