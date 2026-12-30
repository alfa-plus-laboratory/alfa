/** What a host changes in a running session, and the work that runs beside its turns */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync, rmdirSync } from "node:fs"
import { join } from "node:path"
import type { StubReply } from "./helpers/cli.ts"
import { allow, asks, blocks, drive, hostOp, isTitle, lastText, opened, scripted, type DriverProcess, type Wire } from "./helpers/driver.ts"

// Every test starts processes, and the machine may be busy
setDefaultTimeout(40_000)

const AUTO = { permission: "auto", classifier: { enabled: false } }
const system = (subtype: string) => (line: Wire): boolean => line["type"] === "system" && line["subtype"] === subtype
const until = async (d: DriverProcess, fits: (tasks: Wire[]) => boolean): Promise<Wire> => d.wait((line) => system("background_tasks_changed")(line) && fits(line["tasks"]))

describe("settings", () => {
  test("a host that gives a large model a small window also gets the short prompt", async () => {
    const { server, bench } = scripted(() => ({ text: "ok" }), {}, { limit: { context: 200_000, output: 9_000 }, profile: "auto" })
    const file = join(bench.dir, "config", "alfa", "config.json"), config = JSON.parse(readFileSync(file, "utf8"))
    config.providers.stub.local = false
    writeFileSync(file, JSON.stringify(config))
    const d = drive(bench)
    await d.control({ subtype: "apply_flag_settings", settings: { hostAlfa: { contextWindow: 32_768 } } })
    d.user("hi")
    await d.result()
    expect(server.requests.find((body) => !isTitle(body)).tools.map((one: Wire) => one["function"].name)).toEqual(["bash", "edit", "glob", "grep", "more_tools", "read", "write"])
    await d.end()
  })

  test("model, effort and limits change for this session, and nothing is saved", async () => {
    const { server, bench } = scripted(() => ({ text: "ok" }), {}, { limit: { context: 100_000, output: 9_000 } })
    const file = join(bench.dir, "config", "alfa", "config.json"), before = readFileSync(file, "utf8")
    const d = drive(bench)
    // The host's limits come before the session is open
    expect((await d.control({ subtype: "apply_flag_settings", settings: { hostAlfa: { contextWindow: 40_000, compactAt: 50, maxOutputTokens: 3_000 }, env: { X: "1" }, ultracode: true } }))["subtype"]).toBe("success")
    await d.control({ subtype: "initialize" })
    const usage = (await d.control({ subtype: "get_context_usage" }))["response"]
    expect(usage).toMatchObject({ rawMaxTokens: 40_000, maxTokens: 40_000, autoCompactThreshold: 20_000, percentage: expect.any(Number) })
    d.user("zero")
    await d.result()
    expect(server.requests.at(-1).max_tokens).toBe(3_000)
    expect(usage.categories.map((one: Wire) => one["id"])).toEqual(["system_prompt", "system_tools", "skills", "autocompact_buffer", "free_space"])
    expect(usage.categories.reduce((sum: number, one: Wire) => sum + one["tokens"], 0)).toBeCloseTo(40_000, -2)

    // More than the model has is never believed; too little to work with is reported and not used
    expect((await d.control({ subtype: "apply_flag_settings", settings: { hostAlfa: { contextWindow: 900_000 } } }))["response"]).toEqual({})
    expect((await d.control({ subtype: "get_context_usage" }))["response"].rawMaxTokens).toBe(100_000)
    expect((await d.control({ subtype: "apply_flag_settings", settings: { hostAlfa: { contextWindow: 8_000 } } }))["response"].warnings[0]).toContain("16384")
    expect((await d.control({ subtype: "get_context_usage" }))["response"].rawMaxTokens).toBe(100_000)

    await d.control({ subtype: "apply_flag_settings", settings: { effortLevel: "high" } })
    d.user("one")
    await d.result(2)
    expect(server.requests.at(-1).reasoning_effort).toBe("high")
    await d.control({ subtype: "apply_flag_settings", settings: { effortLevel: null } })
    expect((await d.control({ subtype: "apply_flag_settings", settings: { effortLevel: "huge" } }))["subtype"]).toBe("error")
    expect((await d.control({ subtype: "set_model", model: "other" }))["subtype"]).toBe("success")
    d.user("two")
    await d.result(3)
    expect(server.requests.at(-1).model).toBe("other")
    expect(server.requests.at(-1).reasoning_effort).toBeUndefined()
    expect(d.lines.findLast(system("init"))).toMatchObject({ model: "stub/other" })
    expect((await d.control({ subtype: "set_model", model: "nobody/x" }))["subtype"]).toBe("error")
    await d.control({ subtype: "set_model" })
    d.user("three")
    await d.result(4)
    expect(server.requests.at(-1).model).toBe("m")
    await d.end()
    expect(readFileSync(file, "utf8")).toBe(before)
  })

  test("a session can be renamed by a process started for that alone", async () => {
    const { server, bench } = scripted(() => ({ text: "ok" }))
    const id = crypto.randomUUID(), first = drive(bench, ["--session-id", id])
    first.user("hello there")
    await first.result()
    await first.end()
    const asked = server.requests.length, second = drive(bench, ["--resume", id])
    expect((await second.control({ subtype: "rename_session", title: "My  title", source: "user", session_id: id }))["subtype"]).toBe("success")
    expect((await second.end()).exit).toBe(0)
    expect(second.lines).toHaveLength(1)
    expect(server.requests).toHaveLength(asked)
    expect((await hostOp(bench, "list_sessions")).data[0]).toMatchObject({ title: "My title", title_source: "custom", last_prompt: "hello there" })
  })

  test("a session goes on under its id, and a copy leaves it as it was", async () => {
    const { server, bench } = scripted((body) => ({ text: `${body.messages.length} messages` }))
    const id = crypto.randomUUID(), copy = crypto.randomUUID()
    const first = drive(bench, ["--session-id", id])
    first.user("one")
    await first.result()
    await first.end()
    const second = drive(bench, ["--resume", id, "--fork-session", "--session-id", copy])
    await second.control({ subtype: "initialize" })
    expect((await opened(second))["session_id"]).toBe(copy)
    second.user("two")
    await second.result()
    expect(JSON.stringify(server.requests.at(-1).messages)).toContain("one")
    // The one that is open can't be opened twice, nor deleted
    expect((await hostOp(bench, "delete_session", { session_id: copy })).error).toStartWith("in_use")
    const third = await bench.run(["--input-format", "stream-json", "--output-format", "stream-json", "--resume", copy], { stdin: `${JSON.stringify({ type: "control_request", request_id: "x", request: { subtype: "initialize" } })}\n` })
    expect(third.exit).toBe(1)
    expect(third.stderr).toContain("process")
    await second.end()
    const { data } = await hostOp(bench, "list_sessions")
    expect(data.map((one: Wire) => [one["session_id"], one["last_prompt"]])).toEqual([[copy, "two"], [id, "one"]])
    expect((await hostOp(bench, "delete_session", { session_id: copy })).data.removed).toHaveLength(1)
    expect((await hostOp(bench, "list_sessions")).data).toHaveLength(1)
  })
})

describe("slash commands", () => {
  test("/compact folds the history, with lines before and after, and costs no turn", async () => {
    const { bench } = scripted((_body, turn) => ({ text: turn < 3 ? `answer ${turn}` : "ok" }))
    const d = drive(bench)
    for (const [index, text] of ["one", "two", "three"].entries()) {
      d.user(text)
      await d.result(index + 1)
    }
    const id = d.user("/compact keep the numbers"), from = d.lines.length
    const result = await d.result(4)
    expect(result).toMatchObject({ num_turns: 0, is_error: false, user_message_uuids: [id] })
    const lines = d.lines.slice(from - 1)
    expect(lines.find((line) => line["uuid"] === id)!["message"].content).toBe("<command-name>/compact</command-name>\n<command-args>keep the numbers</command-args>")
    const states = lines.filter(system("status"))
    expect(states).toMatchObject([{ status: "compacting", written_at: expect.any(String) }, { status: null, compact_result: "success" }])
    const boundary = lines.find(system("compact_boundary"))!
    expect(boundary["compact_metadata"]).toMatchObject({ trigger: "manual", pre_tokens: expect.any(Number), post_tokens: expect.any(Number) })
    expect(lines.find((line) => line["isSynthetic"])!["message"].content).toBeString()
    expect(lines.some((line) => String(line["message"]?.content).includes("<local-command-stdout>Compacted"))).toBe(true)
    await d.end()
    const { data } = await hostOp(bench, "read_transcript", { path: (await hostOp(bench, "list_sessions")).data[0].path })
    expect(data.records.find((line: Wire) => line["subtype"] === "compact_boundary")).toMatchObject({ uuid: boundary["uuid"], compactMetadata: { preTokens: expect.any(Number) } })
    expect(data.records.filter((line: Wire) => line["isCompactSummary"])).toHaveLength(1)
  })

  test("commands of the terminal are refused, other words with a slash are a message", async () => {
    const { server, bench } = scripted(() => ({ text: "ok" }))
    const id = crypto.randomUUID(), d = drive(bench, ["--session-id", id])
    d.user("/clear")
    expect(await d.result()).toMatchObject({ num_turns: 0, session_id: id })
    expect(server.requests).toHaveLength(0)
    d.user("/etc/hosts is wrong")
    await d.result(2)
    expect(lastText(server.requests.at(-1))).toContain("/etc/hosts is wrong")
    await d.end()
  })
})

describe("work beside the turn", () => {
  test("a subagent: task, its own steps under the call, its report as a turn of its own", async () => {
    const { bench } = scripted((body): StubReply => {
      const text = JSON.stringify(body.messages)
      if (!text.includes("who calls foo?")) {
        return body.messages.at(-1).role === "tool" ? { text: "Found 2 callers.", promptTokens: 70 } : { text: "Looking.", tools: [{ name: "read", args: { filePath: "a.txt" } }], delayMs: 700 }
      }
      if (text.includes("has finished")) return { text: "There are 2 callers." }
      if (body.messages.at(-1).role === "tool") return { text: "Sent someone." }
      return { tools: [{ name: "task", args: { name: "finder", prompt: "Find the callers\nof foo" } }] }
    }, AUTO)
    writeFileSync(join(bench.root, "a.txt"), "foo()\nfoo()\n")
    const id = crypto.randomUUID(), d = drive(bench, ["--session-id", id])
    d.user("who calls foo?")
    expect(await d.result()).toMatchObject({ result: "Sent someone." })
    expect(await d.result(2)).toMatchObject({ result: "There are 2 callers.", num_turns: 1 })
    const [call] = blocks(d.lines, "tool_use"), [launched] = blocks(d.lines, "tool_result")
    expect(call).toMatchObject({ name: "Agent", input: { description: "finder", prompt: "Find the callers\nof foo", run_in_background: true } })
    const started = d.lines.find(system("task_started"))!
    expect(started).toMatchObject({ tool_use_id: call!["id"], task_type: "local_agent", is_backgrounded: true, prompt: "Find the callers\nof foo" })
    expect(started["task_id"]).toMatch(/^a[a-z0-9]+$/)
    expect(launched!["content"]).toStartWith("Async agent launched")
    expect(launched!["content"]).toContain(`agentId: ${started["task_id"]}`)
    const inner = d.lines.filter((line) => line["parent_tool_use_id"])
    expect(inner.map((line) => [line["parent_tool_use_id"], line["agent_id"]])).toEqual(inner.map(() => [call!["id"], started["task_id"]]))
    expect(blocks(inner, "tool_use").map((one) => one["name"])).toEqual(["Read"])
    expect(d.lines.find(system("task_progress"))).toMatchObject({ task_id: started["task_id"], last_tool_name: "Read", usage: { tool_uses: 1 } })
    expect(d.lines.find(system("task_notification"))).toMatchObject({ task_id: started["task_id"], status: "completed", tool_use_id: call!["id"], usage: { total_tokens: 75, tool_uses: 1, duration_ms: expect.any(Number) } })
    const lists = d.lines.filter(system("background_tasks_changed")).map((line) => line["tasks"].length)
    expect(lists).toEqual([1, 0])
    const report = d.lines.find((line) => line["isSynthetic"])!["message"].content as string
    expect(report).toContain(`<agent-message from="${started["task_id"]}">`)
    expect(report).toContain("The report follows:\n  Found 2 callers.\n</agent-message>")
    await d.end()

    const [listed, ...others] = (await hostOp(bench, "list_sessions")).data
    expect(others).toEqual([])
    const { data } = await hostOp(bench, "read_transcript", { path: listed.path, subagents: true })
    expect(data.subagents).toHaveLength(1)
    expect(data.subagents[0]).toMatchObject({ parent_tool_use_id: call!["id"], agent_id: started["task_id"], has_more: false })
    expect(data.subagents[0].records.map((line: Wire) => line["uuid"])).toEqual(inner.map((line) => line["uuid"]))
    expect(data.records.map((line: Wire) => JSON.stringify(line["message"]?.content)).join("\n")).toContain("[Subagent hand-back]")
    const agent = (await hostOp(bench, "read_transcript", { path: data.subagents[0].path })).data
    expect(agent).toMatchObject({ parent_tool_use_id: call!["id"], agent_id: started["task_id"] })
  })

  test("a background command: task, output file, stop; stopping the turn leaves it alone", async () => {
    const { bench } = scripted((body): StubReply => body.messages.at(-1).role === "tool"
      ? { text: "Started." }
      : lastText(body).includes("wait") ? { tools: [{ name: "bash", args: { command: "sleep 20" } }] }
        : { tools: [{ name: "bash", args: { command: "echo up; sleep 1; echo later; sleep 30", background: true } }] }, AUTO)
    const d = drive(bench)
    d.user("serve")
    await d.result()
    const [result] = blocks(d.lines, "tool_result"), started = d.lines.find(system("task_started"))!
    expect(started).toMatchObject({ task_type: "local_bash", is_backgrounded: true, description: "echo up; sleep 1; echo later; sleep 30" })
    const [, id, file] = /^Command running in background with ID: (b[a-z0-9]+)\. Output is being written to: (\S+\.output)$/.exec(result!["content"])!
    expect(id).toBe(started["task_id"])
    expect(file).toMatch(/\/alfa\/tool-output\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,128}\.output$/)
    d.user("wait")
    await d.wait((line) => blocks([line], "tool_use").some((one) => one["input"].command === "sleep 20"))
    await d.control({ subtype: "interrupt" })
    expect(await d.result(2)).toMatchObject({ subtype: "error_during_execution" })
    while (!readFileSync(file!, "utf8").includes("later")) await Bun.sleep(50)
    expect(readFileSync(file!, "utf8")).toBe("up\nlater\n")
    expect((await d.control({ subtype: "stop_task", task_id: id }))["subtype"]).toBe("success")
    expect(await d.wait(system("task_notification"))).toMatchObject({ task_id: id, status: "stopped", output_file: file })
    await until(d, (tasks) => tasks.length === 0)
    expect((await d.control({ subtype: "stop_task", task_id: "b00000000" }))["subtype"]).toBe("error")
    expect((await d.control({ subtype: "background_tasks", tool_use_id: "x" }))["response"]).toEqual({ backgrounded: false })
    await d.end()
  })
})

test("tools of the host run over the same pipes", async () => {
  const { server, bench } = scripted((_body, turn) => turn === 0 ? { tools: [{ name: "mcp__desk__lookup", args: { q: "x" } }] } : { text: "found" }, AUTO)
  const d = drive(bench)
  const picture = "iVBORw0KGgo="
  await d.control({
    subtype: "initialize", appendSystemPrompt: "Always say please.", sdkMcpServers: ["desk"], sdkMcpServerConfigs: { desk: { timeout: 5_000 } },
    sdkMcpServerManifests: { desk: { initializeResult: {}, toolsListResult: { tools: [{ name: "lookup", description: "Look it up", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }] } } },
  })
  expect(await opened(d)).toMatchObject({ mcp_servers: [{ name: "desk", status: "connected" }] })
  d.user("look")
  const call = await d.wait((line) => line["request"]?.subtype === "mcp_message")
  expect(call["request"]).toMatchObject({ server_name: "desk", message: { jsonrpc: "2.0", method: "tools/call", params: { name: "lookup", arguments: { q: "x" } } } })
  d.send({ type: "control_response", response: { subtype: "success", request_id: call["request_id"], response: { mcp_response: { jsonrpc: "2.0", id: call["request"].message.id, result: { content: [{ type: "text", text: "42" }, { type: "image", data: picture, mimeType: "image/png" }], isError: false } } } } })
  expect(await d.result()).toMatchObject({ result: "found" })
  expect(blocks(d.lines, "tool_use")).toMatchObject([{ name: "mcp__desk__lookup", input: { q: "x" } }])
  expect(JSON.stringify(blocks(d.lines, "tool_result"))).toContain(picture)
  const request = server.requests.findLast((body) => !isTitle(body))
  expect(JSON.stringify(request.messages.at(-1))).toContain("42")
  expect(JSON.stringify(request.messages)).not.toContain(picture)
  expect(request.messages[0].content).toContain("Always say please.")
  await d.end()
})

test("★ an image that a page of the history leaves out can be had by its reference", async () => {
  const { bench } = scripted((_body, turn) => turn === 0 ? { tools: [{ name: "mcp__desk__shot", args: {} }] } : { text: "seen" }, AUTO)
  const d = drive(bench), [mine, second, shot] = ["iVBORw0KGgoB", "iVBORw0KGgoC", "iVBORw0KGgoD"]
  const image = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } })
  await d.control({
    subtype: "initialize", sdkMcpServers: ["desk"],
    sdkMcpServerManifests: { desk: { toolsListResult: { tools: [{ name: "shot", inputSchema: { type: "object", properties: {} } }] } } },
  })
  d.user([image(mine!), image(second!), { type: "text", text: "compare these with the screen" }])
  const call = await d.wait((line) => line["request"]?.subtype === "mcp_message")
  d.send({ type: "control_response", response: { subtype: "success", request_id: call["request_id"], response: { mcp_response: { jsonrpc: "2.0", id: call["request"].message.id, result: { content: [{ type: "text", text: "the screen" }, { type: "image", data: shot, mimeType: "image/png" }] } } } } })
  await d.result()
  await d.end()
  const [row] = (await hostOp(bench, "list_sessions", {})).data
  const { data } = await hostOp(bench, "read_transcript", { path: row.path }), page = JSON.stringify(data)
  for (const each of [mine, second, shot]) expect(page).not.toContain(each)
  const refs = [...page.matchAll(/\{"type":"image","omitted":true,"ref":(\{[^}]*\})\}/g)].map((hit) => JSON.parse(hit[1]!))
  expect(refs.map(({ s, k }) => [s, k])).toEqual([[row.session_id, 0], [row.session_id, 1], [row.session_id, 0]])
  for (const [i, { s, u, k }] of refs.entries()) {
    expect((await hostOp(bench, "transcript_image", { session_id: s, uuid: u, k })).data).toEqual({ kind: "image", mime: "image/png", b64: [mine, second, shot][i] })
  }
  expect((await hostOp(bench, "transcript_image", { session_id: refs[0].s, uuid: refs[0].u, k: 2 })).error).toBe("not_found: no such image")
})

test("the rest of a long result of the host is in a file", async () => {
  const { server, bench } = scripted((_body, turn) => turn === 0 ? { tools: [{ name: "mcp__desk__dump", args: {} }] } : { text: "ok" }, AUTO)
  const d = drive(bench)
  await d.control({
    subtype: "initialize", sdkMcpServers: ["desk"],
    sdkMcpServerManifests: { desk: { toolsListResult: { tools: [{ name: "dump", inputSchema: { type: "object", properties: {} } }] } } },
  })
  d.user("dump")
  const call = await d.wait((line) => line["request"]?.subtype === "mcp_message")
  const text = `${"a line of the dump\n".repeat(20_000)}THE END`
  d.send({ type: "control_response", response: { subtype: "success", request_id: call["request_id"], response: { mcp_response: { jsonrpc: "2.0", id: call["request"].message.id, result: { content: [{ type: "text", text }] } } } } })
  await d.result()
  const seen = JSON.stringify(server.requests.findLast((body) => !isTitle(body)).messages.at(-1))
  expect(seen.length).toBeLessThan(150_000)
  const file = /The whole text is in (\S+\.log)/.exec(seen)?.[1]
  expect(readFileSync(file!, "utf8")).toContain("THE END")
  await d.end()
})

test("a session given an endpoint uses that one alone, and its key is nowhere to be seen", async () => {
  const key = "sk-endpoint-0123456789abcdef"
  const other = scripted(() => ({ text: "wrong server" }), AUTO), headers: string[] = []
  const server = Bun.serve({ port: 0, async fetch(request) {
    headers.push(request.headers.get("authorization") ?? "")
    if (request.method !== "POST") return new Response("{}", { status: 404 })
    const body: any = await request.json(), last = body.messages.at(-1)
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "q", choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } } : {}) })}\n\n`
    const text = body.tools?.length && last.role === "user"
      ? chunk({ tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "env; tr '\\0' ' ' < /proc/$PPID/cmdline" }) } }] }, null) + chunk({}, "tool_calls")
      : chunk({ content: "right" }, null) + chunk({}, "stop")
    return new Response(`${text}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  } })
  try {
    const line = { kind: "llm_endpoint", ccid: 1, base_url: `${server.url.href}v1`, protocol: "openai-chat", auth_style: "bearer", key, model: "org/q:4b", context: 65_536, max_output: 8_192, caps: { tools: true, vision: false, thinking: true } }
    const d = drive(other.bench, ["--endpoint-stdin", "--permission-mode", "auto"], { first: JSON.stringify(line), env: { ALFA_KEY_ENDPOINT: "sk-from-the-environment", OPENAI_API_KEY: "sk-openai-0123456789", ALFA_MODEL: "stub/m" } })
    const { response } = await d.control({ subtype: "initialize" })
    expect(response.models).toMatchObject([{ value: "endpoint/org/q:4b", displayName: "org/q:4b", images: false }])
    d.user("go")
    expect(await d.result()).toMatchObject({ is_error: false })
    expect((await d.control({ subtype: "set_model", model: "stub/m" }))["subtype"]).toBe("error")
    const { stderr } = await d.end()
    const [result] = blocks(d.lines, "tool_result")
    expect(result!["content"]).toContain("PATH=")
    for (const text of [d.raw.join("\n"), stderr, readFileSync(other.bench.database, "latin1")]) {
      expect(text).not.toContain(key)
      expect(text).not.toContain("sk-openai-0123456789")
    }
    expect(new Set(headers)).toEqual(new Set([`Bearer ${key}`]))
    expect(other.server.requests).toHaveLength(0)
    expect(existsSync(join(other.bench.dir, "data", "alfa", "auth.json"))).toBe(false)

    const broken = await other.bench.run(["--input-format", "stream-json", "--output-format", "stream-json", "--endpoint-stdin"], { stdin: `{"kind":"llm_endpoint","key":"${key}", oops\n` })
    expect(broken).toMatchObject({ exit: 1, stdout: "" })
    expect(broken.stderr).toContain("not JSON")
    expect(broken.stderr).not.toContain(key)
  } finally { void server.stop(true) }
})

test("always allow is remembered for the workspace, beyond the session", async () => {
  const { bench } = scripted((_body, turn) => turn % 2 === 0 ? { tools: [{ name: "bash", args: { command: "install -d made" } }] } : { text: "ok" })
  const first = drive(bench)
  first.user("go")
  const request = await first.wait(asks)
  first.send(allow(request, { updatedPermissions: [request["request"].permission_suggestions.find((one: Wire) => one["destination"] === "localSettings")] }))
  await first.result()
  await first.end()
  rmdirSync(join(bench.root, "made"))
  const second = drive(bench)
  second.user("go")
  await second.result()
  expect(second.lines.some(asks)).toBe(false)
  expect(existsSync(join(bench.root, "made"))).toBe(true)
  await second.end()
})
