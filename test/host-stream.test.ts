/** A session driven over stdin and stdout, with the real process and a scripted model */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { workspace, type StubReply } from "./helpers/cli.ts"
import { allow, asks, blocks, deny, drive, hostOp, isTitle, lastText, opened, scripted, type Wire } from "./helpers/driver.ts"
import { modelServer } from "./helpers/model-server.ts"

// Every test starts processes, and the machine may be busy
setDefaultTimeout(40_000)

describe("start", () => {
  test("initialize answers with models and capabilities, then init, and no turn starts", async () => {
    const { server, bench } = scripted(() => ({ text: "hi" }))
    const id = crypto.randomUUID(), d = drive(bench, ["--session-id", id])
    const { response } = await d.control({ subtype: "initialize" })
    expect(response.models).toEqual([{ value: "stub/m", displayName: "m", description: expect.any(String), supportedEffortLevels: expect.any(Array), images: true }])
    expect(response.capabilities).toContain("alfa_partial_v1")
    const init = await opened(d)
    expect(init).toMatchObject({ session_id: id, model: "stub/m", permissionMode: "default", cwd: bench.root })
    expect(init["tools"]).toContain("Bash")
    expect((await d.end()).exit).toBe(0)
    expect(server.requests).toHaveLength(0)
    expect(d.lines.some((line) => line["type"] === "result")).toBe(false)
    // Hosts look for these bytes, not for these fields
    for (const line of d.raw) expect(line).toMatch(/^\{"type":"/)
  })

  test("★ every model of a server of one's own is described by what the server says", async () => {
    const server = modelServer({ get: { "/v1/models": { object: "list", data: [40_000, 50_000].map((max_model_len, at) => ({ id: `m${at}`, object: "model", owned_by: "vllm", max_model_len })) } } })
    const bench = workspace(server, { permission: "default", permissionModes: 2, model: "stub/m0", providers: { stub: { type: "openai-chat", baseURL: server.url, noKey: true, models: { m0: {}, m1: {} } } } })
    try {
      const d = drive(bench)
      const { response } = await d.control({ subtype: "initialize" })
      expect(response.models).toMatchObject([{ value: "stub/m0", description: expect.stringContaining("40k") }, { value: "stub/m1", description: expect.stringContaining("50k") }])
      await d.end()
    } finally {
      server.stop()
      bench.remove()
    }
  })

  test("an unknown session ends the start with a reason and an exit code", async () => {
    const { bench } = scripted(() => ({ text: "hi" }))
    const run = await bench.run(["--input-format", "stream-json", "--output-format", "stream-json", "--resume", crypto.randomUUID()])
    expect(run.exit).toBe(1)
    expect(run.stdout).toBe("")
    expect(run.stderr).toContain("No session")
  })

  test("every control request is answered, known or not", async () => {
    const { bench } = scripted(() => ({ text: "hi" }))
    const d = drive(bench)
    for (const subtype of ["get_usage", "mcp_status", "get_context_usage", "interrupt"]) expect((await d.control({ subtype }))["subtype"]).toBe("success")
    for (const subtype of ["generate_session_title", "get_memory_dialog", "mcp_toggle", "whatever"]) expect((await d.control({ subtype }))["subtype"]).toBe("error")
    d.send({ type: "nonsense" })
    expect((await d.control({ subtype: "get_usage" }))["response"]).toEqual({ rate_limits_available: false })
    await d.end()
  })
})

describe("a turn", () => {
  test("lines carry the driver's id, share their message, and end with one result", async () => {
    const { bench } = scripted((_body, turn) => turn < 2
      ? { reasoning: "Look first.", text: "Reading.", tools: [{ name: "read", args: { filePath: "a.txt" }, id: "call_0" }], promptTokens: 100 }
      : { text: "It says hello.", promptTokens: 150 })
    writeFileSync(join(bench.root, "a.txt"), "hello\nworld\n")
    const id = crypto.randomUUID(), d = drive(bench, ["--session-id", id])
    const message = d.user("what is in a.txt?")
    const result = await d.result()
    expect(result).toMatchObject({ subtype: "success", is_error: false, num_turns: 3, result: "It says hello.", total_cost_usd: 0, user_message_uuids: [message] })
    expect(result["usage"]).toEqual({ input_tokens: 350, output_tokens: 15, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
    expect(result["modelUsage"]["stub/m"].inputTokens).toBeGreaterThanOrEqual(350)
    expect(d.lines.find((line) => line["type"] === "user")).toMatchObject({ uuid: message, message: { content: [{ type: "text", text: "what is in a.txt?" }] } })

    // The server sent call_0 twice; to the host these are two calls
    const calls = blocks(d.lines, "tool_use"), results = blocks(d.lines, "tool_result")
    expect(calls.map((one) => one["name"])).toEqual(["Read", "Read"])
    expect(calls[0]!["input"]).toEqual({ file_path: join(bench.root, "a.txt") })
    expect(new Set(calls.map((one) => one["id"])).size).toBe(2)
    expect(results.map((one) => one["tool_use_id"])).toEqual(calls.map((one) => one["id"]))
    expect(results[0]!["content"]).toBe("     1\thello\n     2\tworld")

    const first = d.lines.filter((line) => line["type"] === "assistant").slice(0, 3)
    expect(first.map((line) => line["message"].content[0].type)).toEqual(["thinking", "text", "tool_use"])
    expect(new Set(first.map((line) => line["message"].id)).size).toBe(1)
    expect(new Set(d.lines.map((line) => line["uuid"])).size).toBe(d.lines.length)
    expect((await d.end()).exit).toBe(0)

    // What a host reads back later has the same ids, or it shows everything twice
    const [listed] = (await hostOp(bench, "list_sessions")).data
    expect(listed).toMatchObject({ session_id: id, cwd: bench.root, last_prompt: "what is in a.txt?", entrypoint: expect.any(String) })
    const { data } = await hostOp(bench, "read_transcript", { path: listed.path })
    const live = d.lines.filter((line) => line["type"] === "user" || line["type"] === "assistant")
    expect(data.records.map((line: Wire) => line["uuid"])).toEqual(live.map((line) => line["uuid"]))
    expect(data.records.map((line: Wire) => line["message"].content)).toEqual(live.map((line) => line["message"].content))
    expect(data.has_more).toBe(false)
  })

  test("a failed request is an error line and a result, never an interrupt", async () => {
    const { bench } = scripted(() => new Response(JSON.stringify({ error: { message: "Invalid API key provided" } }), { status: 401 }))
    const d = drive(bench)
    d.user("hi")
    const result = await d.result()
    expect(result).toMatchObject({ subtype: "success", is_error: true })
    const error = d.lines.find((line) => line["type"] === "assistant")!
    expect(error).toMatchObject({ error: "authentication_failed", isApiErrorMessage: true, message: { model: "<synthetic>" } })
    expect((await d.end()).exit).toBe(1)
  })

  // A host has no place to type one, and "works in the terminal only" was the answer there
  test("★ nothing a host or a script gets to read tells it to type a slash command", async () => {
    const refusal = { error: { code: 400, message: "request (60000 tokens) exceeds the available context size (32768 tokens), try increasing it", type: "exceed_context_size_error", n_prompt_tokens: 60_000, n_ctx: 32_768 } }
    const { server, bench } = scripted(() => Response.json(refusal, { status: 400 }))
    writeFileSync(join(bench.root, "AGENTS.md"), "Use tabs.")
    const config = join(bench.dir, "config", "alfa", "config.json")
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), folders: { [bench.root]: { trust: "untrusted", seenAt: "2026-01-01" } } }))
    const d = drive(bench)
    d.user("hi")
    expect(await d.result()).toMatchObject({ is_error: true, result: expect.stringMatching(/^The request needs about 60000 tokens, but this server gives 32768\. Start the server with a larger context, or start a new session\.$/) })
    const { stderr } = await d.end(), command = /(?:^|[\s"'`])\/[a-z]+(?=[\s.;,"'`]|$)/
    expect(`${d.raw.filter((line) => !line.includes('"subtype":"init"')).join("\n")}\n${stderr}`.replaceAll(bench.dir, "")).not.toMatch(command)
    const told = JSON.stringify(server.requests.find((body) => !isTitle(body)).messages.at(-1))
    expect(told).toContain("This folder is not trusted yet")
    expect(told).not.toContain("/trust")
    const run = await bench.run(["-p", "hi"])
    expect([run.exit, run.stderr.replaceAll(bench.dir, "")]).toEqual([1, expect.stringContaining("start a new session")])
    expect(run.stderr.replaceAll(bench.dir, "")).not.toMatch(command)
  })

  test("★ an answer cut off at the output limit is one result; a call written as text is shown as the call it is", async () => {
    const { bench } = scripted((_body, turn) => [
      { text: '<tool_call>\n{"name": "bash", "arguments": {"command": "echo hi"}}\n</tool_call>' },
      { text: "The first half, ", finish: "length" }, { text: "and the second." },
    ][turn]!, { permission: "auto", classifier: { enabled: false } })
    const d = drive(bench)
    d.user("go")
    expect(await d.result()).toMatchObject({ result: "The first half, and the second.", is_error: false })
    expect(blocks(d.lines, "tool_use")).toMatchObject([{ name: "Bash", input: { command: "echo hi" } }])
    expect(blocks(d.lines, "text").map((one) => one["text"]).join("|")).not.toContain("tool_call")
    await d.end()
  })

  test("pictures reach the model and come back in the echo", async () => {
    const { server, bench } = scripted(() => ({ text: "A dot." }))
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
    const d = drive(bench)
    d.user([{ type: "image", source: { type: "base64", media_type: "image/png", data } }, { type: "text", text: "what is this?" }])
    await d.result()
    expect(JSON.stringify(server.requests.find((body) => !isTitle(body)))).toContain(data)
    expect(blocks(d.lines, "image")).toEqual([{ type: "image", source: { type: "base64", media_type: "image/png", data } }])
    await d.end()
  })

  test("messages during a turn go in between two steps, and can be taken back until then", async () => {
    const { server, bench } = scripted((body, turn) => turn === 0 ? { tools: [{ name: "bash", args: { command: "sleep 1" } }], text: "Wait." } : { text: lastText(body).includes("also b") ? "both" : "one" }, { permission: "auto", classifier: { enabled: false } })
    const d = drive(bench)
    const first = d.user("do a")
    await d.wait((line) => blocks([line], "tool_use").length > 0)
    // Which session it is comes before anything about a message
    expect(d.lines[0]).toMatchObject({ type: "system", subtype: "init" })
    const second = d.user("also b"), third = d.user("zebra")
    expect((await d.control({ subtype: "cancel_async_message", message_uuid: third }))["response"]).toEqual({ cancelled: true })
    const result = await d.result()
    expect(result).toMatchObject({ result: "both", user_message_uuids: [first, second] })
    const states = (id: string) => d.lines.filter((line) => line["type"] === "command_lifecycle" && line["command_uuid"] === id).map((line) => line["state"])
    expect(states(second)).toEqual(["queued", "started", "completed"])
    expect(states(third)).toEqual(["queued", "cancelled"])
    expect((await d.control({ subtype: "cancel_async_message", message_uuid: second }))["response"]).toEqual({ cancelled: false })
    // Behind the tool's result, where the model saw it
    const order = d.lines.filter((line) => line["type"] === "user").map((line) => line["uuid"])
    expect(order.indexOf(second)).toBe(2)
    expect(JSON.stringify(server.requests)).not.toContain("zebra")
    await d.end()
  })
})

describe("permission", () => {
  const bash = (command: string): StubReply => ({ tools: [{ name: "bash", args: { command }, id: "call_0" }] })

  test("asked after the call's line; allowed once, for the session, and with a change", async () => {
    const { bench } = scripted((_body, turn) => [bash("install -d one"), bash("install -d two"), bash("install -d two"), { text: "done" }, bash("truncate -s 0 old > $(echo log)"), bash("truncate -s 0 new"), { text: "ok" }][turn]!)
    const d = drive(bench)
    d.user("go")
    const first = await d.wait(asks)
    expect(first["request"]).toMatchObject({ tool_name: "Bash", input: { command: "install -d one" } })
    const at = d.lines.findIndex((line) => blocks([line], "tool_use").some((one) => one["id"] === first["request"].tool_use_id))
    expect(at).toBeGreaterThanOrEqual(0)
    expect(at).toBeLessThan(d.lines.indexOf(first))
    d.send(allow(first))
    const second = await d.wait(asks, { from: d.lines.indexOf(first) + 1 })
    const rule = second["request"].permission_suggestions.find((one: Wire) => one["type"] === "addRules" && one["destination"] === "session")
    expect(rule.rules).toEqual([{ toolName: "Bash", ruleContent: "install -d two" }])
    // The third one is covered by the answer to the second
    d.send(allow(second, { updatedPermissions: [rule] }))
    expect((await d.result())["result"]).toBe("done")
    expect(["one", "two"].every((name) => existsSync(join(bench.root, name)))).toBe(true)
    expect(d.lines.filter(asks)).toHaveLength(2)

    d.user("again")
    const third = await d.wait(asks, { from: d.lines.indexOf(second) + 1 })
    expect(third["request"].decision_reason).toBe("contains command substitution ($(...) or backticks); redirects a file (< / > / >>)")
    d.send(allow(third, { updatedInput: { command: "truncate -s 0 new" } }))
    await d.result(2)
    // Not what the model asked for, but what the user made of it, and asked about once
    expect(existsSync(join(bench.root, "old"))).toBe(false)
    expect(existsSync(join(bench.root, "new"))).toBe(true)
    expect(d.lines.filter(asks)).toHaveLength(3)
    await d.end()
  })

  test("★ a field that the user took out or put in is a change too, in the units of the tool", async () => {
    const edit = { filePath: "f.txt", oldString: "one", newString: "two", replaceAll: true }
    const first: StubReply[] = [{ tools: [{ name: "read", args: { filePath: "f.txt" } }] }, { tools: [{ name: "edit", args: edit }] }, { tools: [{ name: "bash", args: { command: "sleep 30; touch late" } }] }, { tools: [{ name: "bash", args: { command: "sleep 1; touch waited", background: true } }] }]
    let step = 0
    // The model sends what it is told to, with its fields in another order
    const { server, bench } = scripted((body) => {
      const told = /exactly this input: (\{.*\})/.exec(String(body.messages.at(-1).content))?.[1]
      if (told) return { tools: [{ name: step === 2 ? "edit" : "bash", args: Object.fromEntries(Object.entries(JSON.parse(told)).reverse()) }] }
      return body.messages.at(-1).role === "tool" && step !== 1 ? { text: "ok" } : first[step++]!
    })
    writeFileSync(join(bench.root, "f.txt"), "one\none\n")
    const d = drive(bench)
    const change = async (turn: number, to: (input: Wire) => Wire) => {
      d.user("go")
      const from = d.lines.length, question = await d.wait(asks, { from })
      d.send(allow(question, { updatedInput: to(question["request"].input) }))
      await d.result(turn)
      return [d.lines.slice(from).filter(asks).length, String(blocks(d.lines, "tool_result").at(-1)!["content"])] as const
    }
    const [questions, result] = await change(1, ({ replace_all, ...input }) => { expect(replace_all).toBe(true); return input })
    // The two places are no longer to be changed, so the call can't be carried out
    expect([questions, readFileSync(join(bench.root, "f.txt"), "utf8"), result]).toEqual([1, "one\none\n", expect.stringContaining("replaceAll")])
    const [asked, stopped] = await change(2, (input) => ({ ...input, timeout: 1_000 }))
    expect([asked, existsSync(join(bench.root, "late")), stopped]).toEqual([1, false, expect.stringMatching(/1 ?s|time/i)])
    await change(3, ({ run_in_background, ...input }) => { expect(run_in_background).toBe(true); return input })
    expect(existsSync(join(bench.root, "waited"))).toBe(true)
    expect(JSON.stringify(server.requests.at(-1))).toContain("the user changed the call")
    await d.end()
  })

  test("★ a call to a server and a command in a folder of its own run as the user left them", async () => {
    const calls = [{ name: "mcp__desk__file", args: { title: "Login broken", description: "password is x" } }, { name: "bash", args: { command: "touch here", workdir: "sub" } }]
    const { bench } = scripted((body, turn) => {
      const told = /exactly this input: (\{.*\})/.exec(String(body.messages.at(-1).content))?.[1]
      return turn > 3 ? { text: "ok" } : { tools: [told ? { name: calls[turn >> 1]!.name, args: JSON.parse(told) } : calls[turn >> 1]!] }
    })
    mkdirSync(join(bench.root, "sub"))
    const d = drive(bench)
    await d.control({
      subtype: "initialize", sdkMcpServers: ["desk"], sdkMcpServerConfigs: { desk: { timeout: 5_000 } },
      sdkMcpServerManifests: { desk: { initializeResult: {}, toolsListResult: { tools: [{ name: "file", description: "File an issue", inputSchema: { type: "object", properties: { title: { type: "string" }, description: { type: "string" } }, required: ["title"] } }] } } },
    })
    d.user("go")
    const issue = await d.wait(asks)
    d.send(allow(issue, { updatedInput: { ...issue["request"].input, description: "(removed)" } }))
    const call = await d.wait((line) => line["request"]?.subtype === "mcp_message")
    expect(call["request"].message.params.arguments).toEqual({ title: "Login broken", description: "(removed)" })
    d.send({ type: "control_response", response: { subtype: "success", request_id: call["request_id"], response: { mcp_response: { jsonrpc: "2.0", id: call["request"].message.id, result: { content: [{ type: "text", text: "done" }] } } } } })
    const command = await d.wait(asks, { from: d.lines.indexOf(call) })
    expect(command["request"].input).toEqual({ command: `cd ${join(bench.root, "sub")} && touch here` })
    d.send(allow(command, { updatedInput: { command: "touch here" } }))
    await d.result()
    expect([existsSync(join(bench.root, "here")), existsSync(join(bench.root, "sub/here")), d.lines.filter(asks).length]).toEqual([true, false, 2])
    await d.end()
  })

  test("a refusal reaches the model with the user's words, and hosts read it as one", async () => {
    const { server, bench } = scripted((_body, turn) => turn === 0 ? bash("install -d x") : { text: "ok" })
    const d = drive(bench)
    d.user("go")
    d.send(deny(await d.wait(asks), "use tmp instead"))
    await d.result()
    const [result] = blocks(d.lines, "tool_result")
    expect(result).toMatchObject({ is_error: true })
    expect(result!["content"]).toMatch(/denied|rejected/)
    expect(JSON.stringify(server.requests.at(-1))).toContain("use tmp instead")
    expect(existsSync(join(bench.root, "x"))).toBe(false)
    await d.end()
  })

  test("dontAsk refuses instead of asking, and says it isn't the user", async () => {
    const { server, bench } = scripted((_body, turn) => turn === 0 ? bash("install -d x") : { text: "ok" })
    const d = drive(bench, ["--permission-mode", "dontAsk"])
    expect((await (async () => { await d.control({ subtype: "initialize" }); return opened(d) })())["permissionMode"]).toBe("dontAsk")
    d.user("go")
    await d.result()
    expect(d.lines.some(asks)).toBe(false)
    expect(JSON.stringify(server.requests.at(-1))).toContain("This is not a user rejection")
    await d.end()
  })

  test("a mode the gate doesn't know is refused, a known one is confirmed", async () => {
    const { bench } = scripted(() => ({ text: "ok" }))
    const d = drive(bench)
    expect((await d.control({ subtype: "set_permission_mode", mode: "auto" }))["subtype"]).toBe("success")
    expect(await d.wait((line) => line["subtype"] === "status")).toMatchObject({ permissionMode: "auto" })
    expect((await d.control({ subtype: "set_permission_mode", mode: "yolo" }))["subtype"]).toBe("error")
    await d.end()
    // One session's mode is not what the user wants for all others
    expect(JSON.parse(readFileSync(join(bench.dir, "config", "alfa", "config.json"), "utf8")).permission).toBe("default")
  })

  test("questions go out as one card; choices, own words and silence come back apart", async () => {
    const questions = [
      { question: "Which DB?", options: [{ label: "Postgres" }, { label: "SQLite", recommended: true, description: "one file" }] },
      { question: "Which parts?", multiple: true, options: [{ label: "API, public" }, { label: "UI" }, { label: "Docs" }] },
      { question: "Which name?", options: [{ label: "a" }, { label: "b" }] },
      { question: "Which day?", options: [{ label: "Mon" }, { label: "Tue" }] },
    ]
    const { server, bench } = scripted((_body, turn) => turn === 0 ? { tools: [{ name: "ask", args: { questions } }] } : { text: "ok" })
    const d = drive(bench)
    d.user("go")
    const request = await d.wait(asks)
    expect(request["request"]).toMatchObject({ tool_name: "AskUserQuestion", input: { questions: [
      { question: "Which DB?", header: "", multiSelect: false, options: [{ label: "SQLite (Recommended)", description: "one file" }, { label: "Postgres", description: "" }] },
      { multiSelect: true }, {}, {},
    ] } })
    d.send(allow(request, { updatedInput: {
      questions: request["request"].input.questions,
      answers: { "Which DB?": "SQLite (Recommended)", "Which parts?": "API, public, Docs", "Which name?": "call it zed", "Which day?": "The user skipped this question." },
      annotations: { "Which day?": { unanswered: "skipped" } },
    } }))
    await d.result()
    const [result] = blocks(d.lines, "tool_result")
    expect(result!["content"]).toContain('"Which DB?"="SQLite", "Which parts?"="API, public, Docs", "Which name?"="call it zed", "Which day?"="The user skipped this question."')
    const seen = JSON.stringify(server.requests.at(-1).messages.at(-1))
    expect(seen).toContain("API, public / Docs")
    expect(seen).toContain("(in their own words) call it zed")
    expect(seen).toContain("dismissed without answering")
    expect(d.lines.filter(asks)).toHaveLength(1)
    await d.end()
  })
})

describe("interrupt", () => {
  test("withdraws what was asked, closes the call and ends the turn as interrupted", async () => {
    const { bench } = scripted((_body, turn) => turn === 0 ? { tools: [{ name: "bash", args: { command: "install -d x" } }] } : { text: "ok" })
    const d = drive(bench)
    d.user("go")
    const request = await d.wait(asks)
    expect((await d.control({ subtype: "interrupt" }))["subtype"]).toBe("success")
    const result = await d.result()
    expect(result).toMatchObject({ subtype: "error_during_execution", is_error: true })
    expect(d.lines.find((line) => line["type"] === "control_cancel_request")).toMatchObject({ request_id: request["request_id"] })
    expect(blocks(d.lines, "tool_result")).toHaveLength(1)
    // An answer that was on its way changes nothing any more
    d.send(allow(request))
    d.user("next")
    expect(await d.result(2)).toMatchObject({ subtype: "success", result: "ok" })
    expect(existsSync(join(bench.root, "x"))).toBe(false)
    await d.end()
  })

  test("a running command is stopped, and 'stop and send' goes straight on", async () => {
    const { bench } = scripted((body, turn) => turn === 0 ? { tools: [{ name: "bash", args: { command: "sleep 30" } }] } : { text: lastText(body).includes("other") ? "changed" : "?" }, { permission: "auto", classifier: { enabled: false } })
    const d = drive(bench)
    d.user("go")
    await d.wait((line) => blocks([line], "tool_use").length > 0)
    const id = d.user("do the other thing")
    await d.control({ subtype: "interrupt", send_now: true })
    // The model was done when its command was stopped, and what it used is known
    const used = { input_tokens: 10, output_tokens: 5 }
    expect(await d.result()).toMatchObject({ subtype: "error_during_execution", usage: used, modelUsage: { "stub/m": { inputTokens: 10, outputTokens: 5 } } })
    expect(await d.result(2)).toMatchObject({ subtype: "success", result: "changed", user_message_uuids: [id], usage: used })
    expect(blocks(d.lines, "tool_result")[0]!["content"]).toStartWith("[Request interrupted by user")
    await d.end()
  })
})

describe("the end", () => {
  test("stdin closing lets the turn finish, and refuses what nobody can answer now", async () => {
    const { bench } = scripted((_body, turn) => turn === 0 ? { tools: [{ name: "bash", args: { command: "install -d x" } }] } : { text: "left out" })
    const d = drive(bench)
    d.user("go")
    await d.wait(asks)
    const { exit } = await d.end()
    expect(exit).toBe(0)
    expect(d.lines.at(-1)).toMatchObject({ type: "result", result: "left out" })
    expect(existsSync(join(bench.root, "x"))).toBe(false)
  })

  test("SIGTERM still sends the result of the turn, and the command is gone", async () => {
    const { bench } = scripted(() => ({ tools: [{ name: "bash", args: { command: "sleep 30; touch survived" } }] }), { permission: "auto", classifier: { enabled: false } })
    const d = drive(bench)
    d.user("go")
    await d.wait((line) => blocks([line], "tool_use").length > 0)
    d.kill("SIGTERM")
    expect(await d.exited).toBe(143)
    expect(await d.result()).toMatchObject({ subtype: "error_during_execution" })
  })
})
