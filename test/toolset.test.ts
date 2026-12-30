/** Which tools an agent has in its list, and how it reaches the others */
import { afterEach, describe, expect, test } from "bun:test"
import { z } from "zod"
import type { ModelInfo } from "../src/llm/types.ts"
import { mcpBlock } from "../src/prompt/mcp.ts"
import { registerBuiltins } from "../src/tool/builtin.ts"
import { callHint, setMainReach } from "../src/tool/hint.ts"
import { MORE_TOOLS, readCall, redirectDeferred, serverOf, throughMoreTools } from "../src/tool/more_tools.ts"
import { ToolRegistry } from "../src/tool/registry.ts"
import { toolSchema, trimSchema } from "../src/tool/schema.ts"
import { selectTools, type ToolsetInput } from "../src/tool/toolset.ts"
import type { ToolContext, ToolDef } from "../src/tool/types.ts"

/** From which window on the compact profile declares a tool. The others are only reached by name */
const TIERS: Record<string, number> = {
  bash: 32_000, edit: 32_000, glob: 32_000, grep: 32_000, read: 32_000, write: 32_000,
  recall: 48_000, ask: 64_000, skill: 64_000, todo: 64_000,
  job: 128_000, message: 128_000, task: 128_000, webfetch: 128_000, websearch: 128_000,
}
const CORE = ["bash", "edit", "glob", "grep", MORE_TOOLS, "read", "write"]

const tool = (id: string, more: Partial<ToolDef<any>> = {}): ToolDef<any> => ({
  id, description: `The ${id} tool. More about it.`, parameters: z.object({ text: z.string().optional() }),
  ...(TIERS[id] ? { compactFrom: TIERS[id] } : {}),
  execute: async (input) => ({ output: `${id} ran with ${JSON.stringify(input)}`, metadata: { truncated: false } }),
  ...more,
})
const BUILTIN = [...Object.keys(TIERS), "apply_patch", "context", "environment", "exit_plan", "memory", "ssh"].map((id) => tool(id))
const select = (context: number, more: Partial<ToolsetInput> = {}, info: Partial<ModelInfo> = {}) => selectTools({
  builtin: BUILTIN, info: { limit: { context, output: 8_000 }, profile: "compact", ...info }, role: "main", ...more,
})
const ids = (tools: readonly ToolDef<any>[]): string[] => tools.map((one) => one.id)
const more = (set: ReturnType<typeof select>): ToolDef<any> => set.declared.find((one) => one.id === MORE_TOOLS)!
const text = (one: ToolDef<any>): string => typeof one.description === "function" ? one.description() : one.description
const ctx = {} as ToolContext

afterEach(() => setMainReach(undefined))

describe("tiers of the compact profile", () => {
  test("a small window declares what nearly every task needs, a larger one more", () => {
    expect(ids(select(32_768).declared)).toEqual(CORE)
    expect(ids(select(32_000).declared)).toEqual(CORE)
    expect(ids(select(49_152).declared)).toEqual([...CORE, "recall"].sort())
    expect(ids(select(65_536).declared)).toEqual([...CORE, "ask", "recall", "skill", "todo"].sort())
    const large = select(131_072)
    expect(ids(large.declared)).toEqual([...Object.keys(TIERS), MORE_TOOLS].sort())
    expect(ids(large.deferred)).toEqual(["context", "environment", "exit_plan", "memory", "ssh"])
  })

  test("the full profile declares everything and has no more_tools", () => {
    const set = select(200_000, {}, { profile: "full" })
    expect(ids(set.declared)).toEqual(ids(BUILTIN).filter((id) => id !== "apply_patch").sort())
    expect(set.deferred).toEqual([])
    // An unmarked model is one with the full profile
    expect(ids(selectTools({ builtin: BUILTIN, info: { limit: { context: 32_768, output: 4_000 } }, role: "main" }).declared)).toEqual(ids(set.declared))
  })

  test("nobody there: nothing that waits for an answer, not even behind more_tools", () => {
    const set = select(131_072, { unattended: true })
    for (const id of ["ask", "exit_plan"]) expect([...set.reach.declared, ...set.reach.deferred]).not.toContain(id)
    expect(text(more(set))).not.toMatch(/ask|exit_plan/)
  })

  test("a subagent has no tool of the main agent's, and always message", () => {
    const set = select(32_768, { role: "subagent" })
    expect(ids(set.declared)).toEqual([...CORE, "message"].sort())
    for (const id of ["ask", "exit_plan", "task", "todo"]) expect(set.reach.deferred).not.toContain(id)
    expect(ids(select(200_000, { role: "subagent" }, { profile: "full" }).declared)).not.toContain("task")
  })

  test("a task's own list is declared as it is, with message", () => {
    expect(ids(select(32_768, { role: "subagent", only: ["read", "webfetch", "task"] }).declared)).toEqual(["message", "read", "webfetch"])
  })

  test("agentflow is about task and message, so they are in the list", () => {
    expect(ids(select(32_768, { agentflow: true }).declared)).toEqual([...CORE, "message", "task"].sort())
  })

  test("without an SSH configuration there is no ssh", () => {
    expect(select(32_768, { ssh: false }).reach.deferred.has("ssh")).toBe(false)
    expect(select(32_768).reach.deferred.has("ssh")).toBe(true)
  })

  test("the codex profile patches in place of edit and write", () => {
    const set = select(32_768, {}, { promptProfile: "openai-codex" })
    expect(ids(set.declared)).toContain("apply_patch")
    for (const id of ["edit", "write"]) expect([...set.reach.declared, ...set.reach.deferred]).not.toContain(id)
    expect(select(32_768).reach.deferred.has("apply_patch")).toBe(false)
  })

  test("★ the registry's own tools stand in the tiers they are meant for", () => {
    const real = registerBuiltins(new ToolRegistry()).list()
    expect(Object.fromEntries(real.flatMap((one) => one.compactFrom ? [[one.id, one.compactFrom]] : []))).toEqual(TIERS)
  })
})

describe("tools from outside", () => {
  const foreign = (server: string, count: number, size: number, extra: Partial<ToolDef<any>> = {}) =>
    Array.from({ length: count }, (_, at) => tool(`mcp__${server}__t${at}`, { description: `Does ${server} work ${at}. ${"x".repeat(size)}`, rawSchema: { type: "object", properties: {} }, ...extra }))

  test("★ over a tenth of the window whole servers go behind more_tools, the largest first", () => {
    const small = foreign("notes", 2, 100), large = foreign("shop", 30, 600)
    const set = select(200_000, { external: [...small, ...large, tool("host_lookup")] }, { profile: "full" })
    expect(ids(set.declared)).not.toContain(MORE_TOOLS)
    const tight = select(60_000, { external: [...small, ...large, tool("host_lookup")] }, { profile: "full" })
    expect(tight.deferredServers).toEqual(["shop"])
    for (const id of ["mcp__notes__t0", "mcp__notes__t1", "host_lookup"]) expect(ids(tight.declared)).toContain(id)
    expect(tight.deferred).toHaveLength(30)
    expect(text(more(tight))).toContain("mcp__shop__*: 30 tools of the server shop, find one with query")
  })

  test("a tool that asks to be loaded always is, and its server is not called missing", () => {
    const set = select(32_768, { external: [...foreign("shop", 30, 600), ...foreign("notes", 30, 500), tool("mcp__shop__now", { alwaysLoad: true })] })
    expect(ids(set.declared)).toContain("mcp__shop__now")
    expect(set.reach.deferred.has("mcp__shop__t0")).toBe(true)
    expect([set.deferredServers, set.partlyDeferredServers]).toEqual([["notes"], ["shop"]])
    expect(mcpBlock(["notes", "shop"], set.deferredServers, set.partlyDeferredServers)).toContain(
      " The tools of `notes` are not in your tool list: more_tools finds and runs them. Of `shop` only some tools are in your tool list: more_tools finds and runs the others.",
    )
  })

  // Four marked tools of a host took 9,000 of the 23,000 tokens there are to work with
  test("★ in a small window only as many of them as fit, the largest go first", () => {
    const marked = [6_000, 5_000, 4_000, 3_000].map((length, at) => tool(`mcp__host__big${at}`, { alwaysLoad: true, description: "x".repeat(length) }))
    const names = (context: number) => ids(select(context, { external: marked }).declared).filter((id) => id.startsWith("mcp__"))
    expect(names(32_768)).toEqual(["mcp__host__big2", "mcp__host__big3"])
    expect(names(200_000)).toHaveLength(4)
    expect(select(32_768, { external: marked }).partlyDeferredServers).toEqual(["host"])
  })

  test("a few tools of a host program are named, many are searched", () => {
    const host = (count: number) => Array.from({ length: count }, (_, at) => tool(`host_${String(at).padStart(2, "0")}`, { description: "y".repeat(1_000) }))
    expect(text(more(select(32_768, { external: host(12) })))).toContain("host_00, host_01")
    const many = more(select(32_768, { external: host(40) }))
    expect(text(many)).toContain("40 tools of the program that runs this session, find one with query")
    expect(text(many)).not.toContain("host_00")
  })

  test("what a server sent as a schema goes out untouched", () => {
    const rawSchema = { type: "object", properties: { n: { type: "integer", minimum: 1 } }, additionalProperties: false }
    const set = select(200_000, { external: [tool("mcp__a__b", { rawSchema })] })
    expect(set.declared.find((one) => one.id === "mcp__a__b")!.rawSchema).toBe(rawSchema)
  })

  test("the server in a tool's name", () => {
    expect([serverOf("mcp__my_db__run__all"), serverOf("read"), serverOf("mcp__broken")]).toEqual(["my_db", undefined, undefined])
  })
})

describe("texts and schemas", () => {
  const schema = z.object({ count: z.number().int().min(1).max(50).describe("How many"), minimum: z.string().optional(), nested: z.array(z.object({ a: z.string() })).optional() })

  test("nothing in a schema that tells a model nothing", () => {
    const full = JSON.stringify(toolSchema(schema)), compact = JSON.stringify(toolSchema(schema, { bounds: false }))
    for (const one of [full, compact]) { expect(one).not.toMatch(/\$schema|additionalProperties|9007199254740991/); expect(one).toContain("How many") }
    expect(full).toContain('"maximum":50')
    expect(compact).not.toContain('"maximum"')
    // A parameter of that name is a parameter
    expect(compact).toContain('"minimum":{"type":"string"}')
    // An open map says something: which values it takes
    expect(trimSchema({ type: "object", additionalProperties: { type: "string" } })).toEqual({ type: "object", additionalProperties: { type: "string" } })
  })

  test("★ a tool's texts and errors name the tools of the agent that reads them", async () => {
    const bash = tool("bash", {
      description: () => `Long ones: ${callHint("job")}.`,
      execute: async (_input, context) => ({ output: `${callHint("job")} ${context.limits?.bash.lines}`, metadata: { truncated: false } }),
    })
    const builtin = [bash, tool("job")], info = (context: number) => ({ limit: { context, output: 4_000 }, profile: "compact" as const })
    setMainReach({ declared: new Set(["job"]), deferred: new Set() })
    const set = selectTools({ builtin, info: info(32_768), role: "subagent" }), shown = set.declared.find((one) => one.id === "bash")!
    expect(shown.description).toBe("Long ones: `job` in more_tools.")
    expect((await shown.execute({}, ctx)).output).toBe("`job` in more_tools 150")
    const large = selectTools({ builtin, info: info(131_072), role: "main" }).declared.find((one) => one.id === "bash")!
    expect((await large.execute({}, ctx)).output).toBe("`job` 600")
  })
})

describe("more_tools", () => {
  const seen: unknown[] = []
  const fetch = tool("webfetch", {
    description: "Reads a web page. It needs a full address.", catalog: "webfetch(url): the text of a web page",
    parameters: z.object({ url: z.string(), raw: z.boolean().optional() }),
    execute: async (input) => { seen.push(input); return { output: "PAGE", metadata: { truncated: false, url: input.url } } },
  })
  const notes = tool("memory", { parameters: z.object({ action: z.enum(["save", "list"]).describe("What to do"), items: z.array(z.object({ text: z.string(), done: z.boolean().optional() })).optional() }) })
  const set = select(32_768, { builtin: [tool("read"), fetch, notes, tool("skill", { catalog: "skill(name): opens a guide: alfa-config{own}" })], ownSkills: ["release", "review"], external: [] })
  const run = async (input: unknown, context: ToolContext = ctx) => (await more(set).execute(input, context)).output

  test("the list stands in the description, with the user's own guides", () => {
    expect(text(more(set))).toContain("webfetch(url): the text of a web page\n")
    expect(text(more(set))).toContain("skill(name): opens a guide: alfa-config; own guides: release, review")
    expect(text(more(set))).toContain("also memory")
    // Nothing to search: every name is there
    expect(JSON.stringify(more(set).rawSchema)).not.toContain("query")
    expect(more(set).rawSchema).toMatchObject({ required: ["name"] })
  })

  test("a name alone describes the tool, down to the fields of a list", async () => {
    const answer = await run({ name: "memory" })
    expect(answer).toContain("The memory tool. More about it.")
    expect(answer).toContain("action (save | list, needed): What to do")
    expect(answer).toContain("items (list of object, optional)")
    expect(answer).toContain("  text (string, needed)")
    expect(await run({ name: "skill" })).toContain("text (string, optional)")
  })

  test.each([
    ["as asked for", { name: "webfetch", arguments: { url: "https://a.example" } }],
    ["arguments as a JSON string", { name: "webfetch", arguments: '{"url":"https://a.example"}' }],
    ["fields beside the name", { name: "webfetch", url: "https://a.example" }],
    ["the name inside the arguments", { arguments: { name: "webfetch", url: "https://a.example" } }],
    ["everything inside the arguments", { arguments: { name: "webfetch", arguments: { url: "https://a.example" } } }],
    ["the name as it stands in the list", { name: "webfetch(url)", arguments: { url: "https://a.example" } }],
  ])("★ a call %s runs the tool", async (_shape, input) => {
    seen.length = 0
    expect(await run(input)).toBe("PAGE")
    expect(seen).toEqual([{ url: "https://a.example" }])
    expect(throughMoreTools(MORE_TOOLS, input)).toEqual({ tool: "webfetch", input: { url: "https://a.example" } })
  })

  test("query beside a name belongs to the tool", () => {
    expect(readCall({ name: "websearch", query: "bun" })).toEqual({ name: "websearch", arguments: { query: "bun" } })
    expect(readCall({ query: "issues" })).toEqual({ query: "issues" })
    expect(readCall({ name: "skill", arguments: null })).toEqual({ name: "skill" })
    expect(readCall("x")).toEqual({})
  })

  test("a wrong call says what is wrong, and nothing runs", async () => {
    seen.length = 0
    await expect(run({ name: "webfetch", arguments: {} })).rejects.toThrow("webfetch did not run: url is missing. Send the call again with that corrected.")
    await expect(run({ name: "wbfetch", arguments: { url: "x" } })).rejects.toThrow('There is no tool "wbfetch" here. You can reach: memory, skill, webfetch.')
    expect(seen).toEqual([])
  })

  test("★ arguments get the same repairs as those of a declared tool", async () => {
    const got: unknown[] = []
    const job = tool("job", {
      parameters: z.object({ action: z.enum(["output", "kill"]), wait: z.number().optional(), items: z.array(z.object({ text: z.string() })).optional() }),
      execute: async (input) => { got.push(input); return { output: "", metadata: { truncated: false } } },
    })
    const call = async (input: unknown) => (await more(select(32_768, { builtin: [tool("read"), job], external: [] })).execute({ name: "job", arguments: input }, ctx)).output
    await call({ action: "output", wait: "1", items: '[{"text":"a"}]' })
    expect(got).toEqual([{ action: "output", wait: 1, items: [{ text: "a" }] }])
    await expect(call({ action: "output", wait: "soon" })).rejects.toThrow('job did not run: wait must be a number, not "soon". Send')
    await expect(call({ action: "stop", items: 5 })).rejects.toThrow('job did not run: action must be one of output, kill, not "stop"; items.0 must be an object, not 5. Send')
    await expect(call({ act: "kill" })).rejects.toThrow("job did not run: action is missing (you sent act). Send")
    expect(got).toHaveLength(1)
  })

  test("★ the types a Python server writes: references, 'or null' and defaults", async () => {
    const pyd = tool("mcp__s__pyd", { rawSchema: {
      type: "object",
      $defs: {
        Op: { enum: ["eq", "lt"], type: "string" },
        Filter: { type: "object", required: ["field"], properties: { field: { type: "string" }, op: { $ref: "#/$defs/Op", default: "eq" }, not: { anyOf: [{ $ref: "#/$defs/Filter" }, { type: "null" }] } } },
      },
      required: ["filter"],
      properties: {
        filter: { $ref: "#/$defs/Filter", description: "What to keep" },
        limit: { anyOf: [{ type: "integer" }, { type: "null" }], default: 10 },
        mode: { anyOf: [{ enum: ["fast", "slow"], type: "string" }, { type: "null" }], default: null },
        filters: { type: "array", items: { $ref: "#/$defs/Filter" } },
        old: { allOf: [{ $ref: "#/$defs/Op" }] },
      },
    } })
    const large = Array.from({ length: 40 }, (_, at) => tool(`mcp__s__x${at}`, { description: "x".repeat(500) }))
    const answer = (await more(select(32_768, { external: [pyd, ...large] })).execute({ name: "mcp__s__pyd" }, ctx)).output
    expect(answer.slice(answer.indexOf("Arguments:"))).toStartWith([
      "Arguments:",
      "filter (object, needed): What to keep",
      "  field (string, needed)",
      '  op (eq | lt, optional, default "eq")',
      "  not (object, optional)",
    ].join("\n"))
    expect(answer).toContain("\nlimit (integer, optional, default 10)\nmode (fast | slow, optional)\nfilters (list of object, optional)\n  field (string, needed)")
    expect(answer).toEndWith("\nold (eq | lt, optional)")
  })

  test("query lists what fits, by its first sentence", async () => {
    const external = Array.from({ length: 40 }, (_, at) => tool(`mcp__shop__${at % 2 ? "order" : "stock"}_${at}`, { description: `Reads ${at % 2 ? "orders" : "stock"}. ${"x".repeat(500)}` }))
    const large = more(select(32_768, { external }))
    const ask = async (query: string) => (await large.execute({ query }, ctx)).output
    expect((await ask("shop order")).split("\n")).toHaveLength(20)
    expect(await ask("order_1")).toContain("mcp__shop__order_1: Reads orders.\n")
    expect(await ask("shop")).toContain("(10 more: use a longer query)")
    expect(await ask("invoice")).toStartWith('No tool matches "invoice". You can reach: ')
  })

  test("the reminder about the plan counts the tool that ran", async () => {
    const asked: string[] = []
    expect(await run({ name: "webfetch", arguments: { url: "x" } }, { nudge: (id: string) => { asked.push(id); return "REMINDER" } } as unknown as ToolContext)).toBe("PAGE\n\nREMINDER")
    expect(asked).toEqual(["webfetch"])
  })

  test("★ a deferred tool called directly means the call through more_tools", () => {
    expect(redirectDeferred(set.declared, { tool: "webfetch", input: { url: "x" } })).toEqual({ tool: MORE_TOOLS, input: { name: "webfetch", arguments: { url: "x" } } })
    expect(redirectDeferred(set.declared, { tool: "webfetch", input: '{"url":"x"}' })).toEqual({ tool: MORE_TOOLS, input: { name: "webfetch", arguments: { url: "x" } } })
    expect(redirectDeferred(set.declared, { tool: "nothing", input: {} })).toBeUndefined()
    expect(redirectDeferred([tool("read")], { tool: "webfetch", input: {} })).toBeUndefined()
  })
})
