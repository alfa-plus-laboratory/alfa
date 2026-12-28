/** What a model is shown of each tool, in the full and the compact profile and as a subagent. */
import { describe, expect, test } from "bun:test"
import { z } from "zod"
import { contextLimits } from "../src/agent/limits.ts"
import { registerBuiltins } from "../src/tool/builtin.ts"
import { withReach, type Reach } from "../src/tool/hint.ts"
import { presentTool, type Presentation } from "../src/tool/present.ts"
import { ToolRegistry } from "../src/tool/registry.ts"
import type { ToolDef } from "../src/tool/types.ts"

const tools = registerBuiltins(new ToolRegistry()).list()
const limits = (context: number) => contextLimits({ context, output: 8_000 })
const reach = (declared: string[], deferred: string[] = []): Reach => ({ declared: new Set(declared), deferred: new Set(deferred) })
type Schema = { properties: Record<string, { description?: string; type?: string }>; required?: string[] }
const schema = (tool: ToolDef<any>) => (tool.rawSchema ?? z.toJSONSchema(tool.parameters, { io: "input" })) as Schema
const shown = (id: string, options: Presentation = {}) => {
  const tool = presentTool(tools.find((one) => one.id === id)!, options)
  return { description: tool.description as string, schema: schema(tool) }
}
const size = (options: Presentation, ids: (tool: ToolDef<any>) => boolean) =>
  tools.filter(ids).map((tool) => shown(tool.id, options)).reduce((sum, { description, schema }) => sum + description.length + JSON.stringify(schema).length, 0)

test("every tool has a text for a small model that is shorter and asks for nothing the tool doesn't take", () => {
  for (const { id } of tools.filter((tool) => tool.id !== "apply_patch")) {
    const full = shown(id), compact = shown(id, { profile: "compact" })
    expect([id, compact.description.length < full.description.length]).toEqual([id, true])
    for (const name of Object.keys(compact.schema.properties)) expect([id, name in full.schema.properties]).toEqual([id, true])
    expect([id, compact.schema.required ?? []]).toEqual([id, full.schema.required ?? []])
  }
})

// They go out with every request: 32k is where a hundred tokens more are felt
test("★ the texts stay within what the window can spare", () => {
  expect(size({}, (tool) => tool.id !== "apply_patch")).toBeLessThan(21_500)
  for (const [context, most] of [[32_000, 3_000], [64_000, 5_700], [128_000, 9_000]] as const) {
    expect(size({ profile: "compact", limits: limits(context) }, (tool) => (tool.compactFrom ?? Infinity) <= context)).toBeLessThan(most)
  }
})

test("which tools a small model has in its list", () => {
  const at = (context: number) => tools.filter((tool) => (tool.compactFrom ?? Infinity) <= context).map((tool) => tool.id)
  expect(at(32_000)).toEqual(["bash", "edit", "glob", "grep", "read", "write"])
  expect(at(64_000)).toEqual(["ask", "bash", "edit", "glob", "grep", "read", "recall", "skill", "todo", "write"])
  expect(at(128_000)).toEqual(["ask", "bash", "edit", "glob", "grep", "job", "message", "read", "recall", "skill", "task", "todo", "webfetch", "websearch", "write"])
  // The others need a line of their own, or be few enough to be named
  const silent = tools.filter((tool) => tool.compactFrom !== 32_000 && tool.catalog === undefined).map((tool) => tool.id)
  expect(silent).toEqual(["apply_patch", "context", "environment", "exit_plan", "memory", "message", "ssh"])
})

describe("texts that depend on the session", () => {
  test("the numbers are those of the window", () => {
    expect(shown("read").description).toContain("Up to 2000 lines or 50 KB")
    expect(shown("read", { limits: limits(32_000) }).description).toContain("Up to 200 lines or 9 KB")
    expect(shown("read", { profile: "compact", limits: limits(32_000) }).schema.properties["limit"]!.description).toStartWith("Number of lines. Default 200.")
    expect(shown("grep", { limits: limits(64_000) }).description).toContain("At most 60 matches")
  })

  test("★ a tool is named the way the model can reach it", () => {
    const background = (declared: boolean) => withReach(reach(declared ? ["job"] : [], ["job"]), () => shown("bash", { profile: "compact" })).schema.properties["background"]!.description
    expect(background(true)).toEndWith("Read or stop it with job.")
    expect(background(false)).toEndWith("Read or stop it with job in more_tools.")
  })

  test("a model that changes files with apply_patch isn't sent to edit", () => {
    const codex = <T>(run: () => T) => withReach(reach(["read", "grep", "glob", "apply_patch"]), run)
    expect(shown("bash").description).toContain("For files use read, grep, glob, edit and write instead of cat")
    expect(codex(() => shown("bash")).description).toContain("For files use read, grep, glob and apply_patch instead of cat")
    expect(codex(() => shown("read")).description).not.toContain("`edit`")
  })

  test("a folder to run in is only offered where there is room for it, and always obeyed", () => {
    expect(shown("bash", { profile: "compact", limits: limits(64_000) }).schema.properties).not.toHaveProperty("workdir")
    expect(shown("bash", { profile: "compact", limits: limits(128_000) }).schema.properties).toHaveProperty("workdir")
    expect(presentTool(tools.find((one) => one.id === "bash")!, { profile: "compact" }).parameters.parse({ command: "x", workdir: "sub" })).toEqual({ command: "x", workdir: "sub" })
  })

  test("★ only a subagent is offered to wait for an answer", () => {
    expect(shown("message").schema.properties).not.toHaveProperty("wait")
    for (const profile of ["full", "compact"] as const) {
      const subagent = shown("message", { profile, subagent: true })
      expect(subagent.description).toContain('"main", the agent that gave you this job')
      expect(subagent.schema.properties).toHaveProperty("wait")
    }
    expect(presentTool(tools.find((one) => one.id === "message")!, { subagent: true }).parameters.parse({ to: "main", text: "x", wait: true })).toEqual({ to: "main", text: "x", wait: true })
  })
})

test("synonyms and other units are accepted without being announced", () => {
  const todo = tools.find((one) => one.id === "todo")!
  expect(JSON.stringify(shown("todo", { profile: "compact" }).schema)).not.toContain("in_progress")
  expect(todo.parameters.parse({ items: [{ text: "a", status: "in_progress" }] })).toEqual({ items: [{ text: "a", status: "active" }] })
})
