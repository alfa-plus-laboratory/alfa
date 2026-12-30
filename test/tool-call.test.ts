/**
 * Reading tool calls the way small models write them.
 *
 * Two mistakes are possible here and they don't weigh the same. Refusing a call that was
 * clear costs a round. Running one that was not clear writes half a file, so every test about
 * a repair has one next to it about what must not be repaired.
 */
import { describe, expect, test } from "bun:test"
import { z } from "zod"
import { coerceArguments, cutOffCall, explainBadCall, newCallID, parseArguments, repairCall, resolveToolName, runTool } from "../src/llm/tool-call.ts"
import { findLeakedCalls } from "../src/llm/leaked-calls.ts"
import type { ToolContext, ToolDef } from "../src/tool/types.ts"
import { builtins } from "./helpers/model-server.ts"

const value = (text: string) => { const parsed = parseArguments(text); return parsed.ok ? parsed.value : parsed }

describe("ids", () => {
  test("nine letters and digits: some chat templates refuse the conversation over anything else", () => {
    const ids = Array.from({ length: 500 }, newCallID)
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9]{9}$/)
    expect(new Set(ids).size).toBe(500)
  })
})

describe("the name", () => {
  const names = ["bash", "edit", "glob", "grep", "read", "webfetch", "write"]
  test("case, separators, prefixes and the names other agents use", () => {
    const cases: Record<string, string> = {
      Read: "read", read_file: "read", ReadFile: "read", "functions.read": "read", "read<|channel|>commentary": "read", list_directory: "read",
      WebFetch: "webfetch", web_fetch: "webfetch", str_replace: "edit", run_shell_command: "bash", Bash: "bash", search_files: "grep", write_file: "write",
    }
    for (const [name, id] of Object.entries(cases)) expect([name, resolveToolName(name, names)]).toEqual([name, id])
  })
  test("not for a tool that isn't declared, nor for a name that could be two", () => {
    expect(resolveToolName("read_file", ["bash"])).toBeUndefined()
    expect(resolveToolName("delete_everything", names)).toBeUndefined()
    expect(resolveToolName("MY-TOOL", ["my_tool", "mytool"])).toBeUndefined()
    // An own tool of that name comes before the alias
    expect(resolveToolName("read_file", ["read", "read_file"])).toBe("read_file")
  })
})

describe("the JSON", () => {
  test("mistakes with one meaning", () => {
    expect(value('{"a": 1, "b": [1, 2,],}')).toEqual({ a: 1, b: [1, 2] })
    expect(value("{'a': 'it is', b: True, c: None}")).toEqual({ a: "it is", b: true, c: null })
    expect(value('{"a": "line one\nline two\ttab"}')).toEqual({ a: "line one\nline two\ttab" })
    expect(value('{"pattern": "\\d+\\s\\w"}')).toEqual({ pattern: "\\d+\\s\\w" })
    expect(value('```json\n{"a": 1}\n```')).toEqual({ a: 1 })
    expect(value('"{\\"a\\": 1}"')).toEqual({ a: 1 })
    expect(value('{"a": {"b": "c"}')).toEqual({ a: { b: "c" } })
    expect(value('{"command": "ls"')).toEqual({ command: "ls" })
    expect(value('{"a": 1}}</tool_call>')).toEqual({ a: 1 })
    expect(value('{}{"a": 1}')).toEqual({ a: 1 })
    expect(value("")).toEqual({})
  })
  test("good JSON goes through untouched, whatever is inside its strings", () => {
    const nasty = { content: "a \"quoted\" \\ back\\slash \u0000 </tool_call> {\"x\": 1,}", n: -1.5e3, deep: [[{}]] }
    expect(value(JSON.stringify(nasty))).toEqual(nasty)
  })
  test("★ cut off is never completed: not in a string, a number, or before a value", () => {
    for (const text of ['{"filePath": "a.ts", "content": "half of the fi', '{"a": "x", "n": 12', '{"a": "x",', '{"a": "x", "b"', '{"a":', '{"a": "ends with \\', "{", '{"a": tr'])
      expect([text, value(text)]).toEqual([text, { ok: false, cut: true, problem: expect.any(String) }])
  })
  test("anything else is an error that says where", () => {
    expect(value('{"a": "x" "b": 1}')).toMatchObject({ ok: false, cut: false, problem: expect.stringContaining("character 11") })
    expect(value('{"content": "say "hi" now"}')).toMatchObject({ ok: false, cut: false })
    expect(value("[1, 2]")).toMatchObject({ ok: false, cut: false })
    expect(value("just words")).toMatchObject({ ok: false })
  })
  test("a key named like a property of every object stays data", () => {
    const parsed = value("{'__proto__': {'x': 1}, a: 1,}") as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual(["__proto__", "a"])
    expect(({} as { x?: number }).x).toBeUndefined()
  })
})

describe("the arguments' types and names", () => {
  const schema = z.toJSONSchema(z.object({
    filePath: z.string(), limit: z.number().optional(), all: z.boolean().optional(), kind: z.enum(["file", "folder"]).optional(),
    items: z.array(z.object({ id: z.number(), text: z.string() })).optional(), either: z.union([z.string(), z.number()]).optional(), nothing: z.string().nullable().optional(),
  })) as Record<string, unknown>
  const fixed = (input: Record<string, unknown>) => coerceArguments(input, schema)

  test("text for a number, a flag, a list; null for not given; snake_case", () => {
    expect(fixed({ file_path: "a", limit: "20", all: "True", kind: "File", items: '[{"id": "1", "text": "2"}]' })).toEqual({ filePath: "a", limit: 20, all: true, kind: "file", items: [{ id: 1, text: "2" }] })
    expect(fixed({ filePath: "a", limit: null, nothing: null })).toEqual({ filePath: "a", nothing: null })
    expect(fixed({ path: "a", items: { id: 1, text: "x" } })).toEqual({ filePath: "a", items: [{ id: 1, text: "x" }] })
  })
  test("what is right already, or has two readings, stays as it is", () => {
    const right = { filePath: "12", limit: 3, either: "7", kind: "folder", extra: { a: 1 } }
    expect(fixed(right)).toEqual(right)
    expect(fixed({ filePath: "a", limit: "many", all: "yes" })).toEqual({ filePath: "a", limit: "many", all: "yes" })
    // Two candidates for the missing one
    expect(fixed({ path: "a", file: "b" })).toEqual({ path: "a", file: "b" })
    // Nothing given is ever overwritten
    expect(fixed({ filePath: "a", path: "b", file_path: "c" })).toEqual({ filePath: "a", path: "b", file_path: "c" })
  })
})

describe("both together, on the real tools", () => {
  test("a call written the way another agent wants it", () => {
    expect(repairCall({ tool: "Read", text: '{"file_path": "/tmp/a.ts", "offset": "10", "limit": null}' }, builtins)).toEqual({ tool: "read", input: { filePath: "/tmp/a.ts", offset: 10 } })
    expect(repairCall({ tool: "str_replace", text: '{"path": "a", "old_str": "x", "new_str": "y"}' }, builtins)).toEqual({ tool: "edit", input: { filePath: "a", oldString: "x", newString: "y" } })
    expect(repairCall({ tool: "nope", text: "{}" }, builtins)).toBeUndefined()
    expect(repairCall({ tool: "write", text: '{"filePath": "a", "content": "ha' }, builtins)).toBeUndefined()
  })
  test("a tool that isn't declared can be taken over by one that is", () => {
    const redirect = (call: { tool: string; input: unknown }) => (call.tool === "jira_search" ? { tool: "bash", input: { command: `jira ${JSON.stringify(call.input)}` } } : undefined)
    expect(repairCall({ tool: "jira_search", text: '{"q": 1}' }, builtins, redirect)).toEqual({ tool: "bash", input: { command: 'jira {"q":1}' } })
  })
  test("the error is one sentence that says what to do, without the arguments", () => {
    const long = "x".repeat(5_000)
    const cut = explainBadCall({ tool: "write", text: `{"filePath": "a.ts", "content": "${long}` }, builtins)
    expect(cut).toContain("cut off after about 50")
    expect(cut).toContain("smaller parts")
    expect(cut).not.toContain("xxx")
    expect(cutOffCall("bash", 10)).not.toContain("Write the file")
    expect(explainBadCall({ tool: "read", text: '{"offset": 1}' }, builtins)).toBe("read did not run: filePath is missing. Send the call again with that corrected.")
    // "Missing" about something that was sent has the same call sent again
    expect(explainBadCall({ tool: "bash", text: '{"command": ["ls", "-la"]}' }, builtins)).toBe("bash did not run: command must be a string, not a list. Send the call again with that corrected.")
    expect(explainBadCall({ tool: "read", text: '{"filePath": "a" "b"}' }, builtins)).toContain("not valid JSON")
    const unknown = explainBadCall({ tool: "launch", text: "{}" }, builtins.filter((one) => ["bash", "read"].includes(one.id)))
    expect(unknown).toBe('There is no tool "launch". The tools are: bash, read. Nothing ran.')
  })
})

describe("runTool", () => {
  const seen: unknown[] = []
  const ctx = (signal = new AbortController().signal) => ({ abortSignal: signal, metadata() {} }) as unknown as ToolContext
  const mcp: ToolDef<any> = {
    id: "mcp_x", description: "", parameters: z.looseObject({}), rawSchema: { type: "object", properties: { n: { type: "integer" } } },
    async execute(args) { seen.push(args); return { output: "ran", metadata: { truncated: false } } },
  }
  test("a tool with a foreign schema gets its types put right: nobody else checks them", async () => {
    expect(await runTool(mcp, { n: "3" }, () => ctx())).toBe("ran")
    expect(seen).toEqual([{ n: 3 }])
  })
  test("★ nothing runs once the step was given up", async () => {
    await expect(runTool(mcp, {}, () => ctx(AbortSignal.abort()))).rejects.toThrow()
    expect(seen).toHaveLength(1)
  })
})

describe("calls written as text", () => {
  const read = { tool: "read", input: { filePath: "a.ts" }, valid: true }
  const forms: Record<string, string> = {
    "Hermes": '<tool_call>\n{"name": "read", "arguments": {"filePath": "a.ts"}}\n</tool_call>',
    "Hermes, closing tag missing": '<tool_call>{"name": "read", "arguments": {"filePath": "a.ts"}}',
    "Qwen": "<tool_call>\n<function=read>\n<parameter=filePath>\na.ts\n</parameter>\n</function>\n</tool_call>",
    "Qwen, opening tag missing": "<function=read>\n<parameter=filePath>\na.ts\n</parameter>\n</function>\n</tool_call>",
    "bare JSON": '{"name": "read", "arguments": {"filePath": "a.ts"}}',
    "JSON in JSON": '{"name": "Read", "arguments": "{\\"filePath\\": \\"a.ts\\"}"}',
    "OpenAI's shape": '{"type": "function", "function": {"name": "read", "arguments": {"filePath": "a.ts"}}}',
    "Llama": '{"type": "function", "name": "read", "parameters": {"filePath": "a.ts"}}',
    "Mistral": '[TOOL_CALLS]read[ARGS]{"filePath": "a.ts"}',
    "Mistral, list": '[TOOL_CALLS] [{"name": "read", "arguments": {"filePath": "a.ts"}}]',
    "GLM": "<tool_call>read\n<arg_key>filePath</arg_key>\n<arg_value>a.ts</arg_value>\n</tool_call>",
    "MiniMax": '<minimax:tool_call>\n<invoke name="read">\n<parameter name="filePath">a.ts</parameter>\n</invoke>\n</minimax:tool_call>',
    "gpt-oss": '<|channel|>commentary to=functions.read <|constrain|>json<|message|>{"filePath": "a.ts"}<|call|>',
  }
  for (const [name, text] of Object.entries(forms)) {
    test(`${name}: found, and alone`, () => {
      expect(findLeakedCalls({ text }, builtins)).toEqual({ calls: [read], alone: true, inThinking: false })
      expect(findLeakedCalls({ text: `Let me look.\n${text}` }, builtins)).toMatchObject({ calls: [read], alone: false })
      expect(findLeakedCalls({ text: "", thinking: `I should call it: ${text}` }, builtins)).toMatchObject({ calls: [read], alone: false, inThinking: true })
    })
  }

  test("several at once, in their order, with their types", () => {
    const text = "<tool_call>\n<function=read>\n<parameter=filePath>\na.ts\n</parameter>\n<parameter=limit>\n5\n</parameter>\n</function>\n</tool_call>\n<tool_call>\n<function=bash>\n<parameter=command>\necho '</function>'\nls\n</parameter>\n</function>\n</tool_call>"
    expect(findLeakedCalls({ text }, builtins)).toEqual({
      calls: [{ tool: "read", input: { filePath: "a.ts", limit: 5 }, valid: true }, { tool: "bash", input: { command: "echo '</function>'\nls" }, valid: true }],
      alone: true, inThinking: false,
    })
    const list = '[{"name": "read", "arguments": {"filePath": "a.ts"}}, {"name": "glob", "arguments": {"pattern": "*"}}]'
    expect(findLeakedCalls({ text: list }, builtins)).toMatchObject({ calls: [{ tool: "read" }, { tool: "glob" }], alone: true })
  })

  test("★ cut off or incomplete: found, so it can be asked for again, but not valid", () => {
    for (const text of [
      "<tool_call>\n<function=write>\n<parameter=filePath>\na.ts\n</parameter>\n<parameter=content>\nhalf of the fi",
      '<tool_call>{"name": "write", "arguments": {"filePath": "a.ts", "content": "half of',
      "<function=write>\n<parameter=filePath>\na.ts\n</parameter>\n</function>",
    ]) expect([text, findLeakedCalls({ text }, builtins)?.calls.map((one) => [one.tool, one.valid])]).toEqual([text, [["write", false]]])
  })

  test("★ a quotation or an example is never alone; a name that is no tool is nothing at all", () => {
    expect(findLeakedCalls({ text: '```json\n{"name": "read", "arguments": {"filePath": "a.ts"}}\n```' }, builtins)?.alone).toBe(false)
    expect(findLeakedCalls({ text: '<tool_call>{"name": "launch", "arguments": {}}</tool_call>' }, builtins)).toBeUndefined()
    for (const text of ["", "Done. All tests pass.", '{"name": "alfa", "version": "1.0"}', "if (a < b) { x[1] }", '{"name": "read"}', "<function=>"]) expect([text, findLeakedCalls({ text }, builtins)]).toEqual([text, undefined])
  })

  test("a long text without markup, or full of braces, is no trouble", () => {
    const started = performance.now()
    findLeakedCalls({ text: "{".repeat(20_000) + '{"name": '.repeat(500) + "<tool_call>".repeat(2_000) }, builtins)
    expect(performance.now() - started).toBeLessThan(500)
  })
})
