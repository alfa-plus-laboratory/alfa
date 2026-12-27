/**
 * How much alfa sends before the user's first word, and whether every tool it names can be
 * called. Both only go wrong slowly: a sentence here, a renamed tool there.
 *
 * The limits are bytes, because a tokenizer would be a dependency for one test. These texts
 * come to 4.3 bytes per token with the tokenizers of the GPT and Qwen models, so 5,700 bytes
 * are 1,350 tokens. In a window of 32k there is nothing to spare: a word more in one place
 * needs a word less in another.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { loadConfig } from "../src/config/config.ts"
import type { HostOptions } from "../src/host/types.ts"
import { buildRegistry } from "../src/llm/setup.ts"
import type { ModelInfo } from "../src/llm/types.ts"
import { agentflowBlock } from "../src/prompt/agentflow.ts"
import { builtinSkills } from "../src/prompt/builtin-skills.ts"
import { safetyBlock } from "../src/prompt/safety.ts"
import { subagentBlock } from "../src/prompt/subagent.ts"
import { buildSystem } from "../src/prompt/system.ts"
import { untrustedBlock } from "../src/prompt/untrusted.ts"
import { registerBuiltins } from "../src/tool/builtin.ts"
import { ToolRegistry } from "../src/tool/registry.ts"
import { stubServer, type StubServer } from "./helpers/cli.ts"
import { hostBench, type HostBench } from "./helpers/host.ts"

const bytes = (text: string): number => Buffer.byteLength(text)
const BUILTIN = registerBuiltins(new ToolRegistry()).list()
/** False = the tools have no compact texts yet, and the sums would only measure that */
const COMPACT_TEXTS = BUILTIN.some((tool) => tool.compactFrom !== undefined)

let server: StubServer, bench: HostBench
beforeEach(() => { server = stubServer((body) => body.tools?.some((one: any) => one.function.name === "task") && !JSON.stringify(body.messages).includes("tool_calls") && JSON.stringify(body.messages).includes("DISPATCH")
  ? { tools: [{ name: "task", args: { name: "scout", prompt: "Look around" } }] } : { text: "done" }); bench = hostBench(server) })
afterEach(async () => { await bench.close(); await server.stop() })

interface Case { profile: "full" | "compact"; context: number; info?: Partial<ModelInfo>; options?: Partial<HostOptions>; agentflow?: boolean; agents?: string; ask?: string }
interface Request { system: string; user: string; tools: Array<{ name: string; description: string; parameters: unknown }> }

/** The request that goes out for a new session's first message */
async function first(one: Case): Promise<Request> {
  if (one.agents) await Bun.write(`${bench.root}/AGENTS.md`, one.agents)
  Bun.spawnSync(["git", "init", "-qb", "main"], { cwd: bench.root })
  const { info } = buildRegistry({ config: loadConfig() }).resolve("stub/m")
  const host = await bench.open({ mode: "default", ...one.options, model: { spec: "local/qwen3.6-27b", ref: info.ref, info: { ...info, profile: one.profile, limit: { context: one.context, output: 8_000 }, ...one.info } } })
  if (one.agentflow) host.setAgentflow(6)
  await host.runTurn({ text: one.ask ?? "Fix the off-by-one error in src/total.ts." })
  return read(server.requests[0])
}
function read(body: any): Request {
  const of = (role: string) => body.messages.filter((message: any) => message.role === role)
    .flatMap((message: any) => typeof message.content === "string" ? message.content : message.content.map((part: any) => part.text)).join("\n\n").replaceAll(bench.root, "/home/u/project")
  return { system: of("system"), user: of("user"), tools: body.tools.map((tool: any) => tool.function) }
}

describe("size", () => {
  test.skipIf(!COMPACT_TEXTS).each<[string, number, Case]>([
    ["a window of 32k", 5_700, { profile: "compact", context: 32_768 }],
    ["32k with nobody there", 5_900, { profile: "compact", context: 32_768, options: { unattended: true } }],
    ["the compact profile with everything on", 15_000, { profile: "compact", context: 131_072, agentflow: true, agents: "Tests: sh test.sh", options: { mode: "bypass" } }],
    ["the full profile with agentflow", 34_000, { profile: "full", context: 200_000, agentflow: true }],
  ])("%s", async (_name, limit, one) => {
    const request = await first(one)
    expect(bytes(request.system) + bytes(request.user) + bytes(JSON.stringify(request.tools))).toBeLessThan(limit)
  })

  test("the system prompt alone", async () => {
    const compact = await first({ profile: "compact", context: 32_768 })
    expect(bytes(compact.system)).toBeLessThan(2_000)
    // What the session itself says before the user's sentence: the branch, and no note
    expect(bytes(compact.user)).toBeLessThan(350)
    await bench.close(); bench = hostBench(server); server.requests.length = 0
    expect(bytes((await first({ profile: "full", context: 200_000 })).system)).toBeLessThan(11_500)
  })

  test("the blocks", () => {
    const flow = { window: 6, total: 100 }, template = (name: "default" | "anthropic" | "openai-codex") =>
      buildSystem({ template: name, cwd: "/p", root: "/p", instructions: [] }).parts[0]!.split("\n# Acting on the user's machine")[0]!
    for (const [name, text, limit] of [
      ["default", template("default"), 5_800], ["anthropic", template("anthropic"), 5_200], ["codex", template("openai-codex"), 5_300],
      ["safety", safetyBlock(), 1_900], ["untrusted", untrustedBlock(), 1_800],
      ["agentflow", agentflowBlock({ ...flow, profile: "full" }), 1_850], ["agentflow compact", agentflowBlock({ ...flow, profile: "compact" }), 920], ["agentflow serial", agentflowBlock({ ...flow, profile: "compact", serial: true }), 650],
      ["subagent", subagentBlock("full"), 1_450], ["subagent compact", subagentBlock("compact"), 600],
    ] as const) expect(`${name}: ${bytes(text) <= limit ? "fits" : `${bytes(text)} bytes`}`).toBe(`${name}: fits`)
  })
})

describe("names", () => {
  const ALL = new Set([...BUILTIN.map((tool) => tool.id), "exit_plan", "more_tools"])
  /** Not words of ordinary English, so they count without backticks too */
  const TELLING = ["apply_patch", "exit_plan", "glob", "grep", "more_tools", "todo", "webfetch", "websearch"]
  const named = (text: string): string[] => [...new Set([
    ...[...text.matchAll(/`([a-z_]+)`/g)].map((match) => match[1]!).filter((name) => ALL.has(name)),
    ...[...text.matchAll(/\bthe ([a-z_]+) tool\b/g)].map((match) => match[1]!).filter((name) => ALL.has(name)),
    ...TELLING.filter((name) => new RegExp(`(?<![\\w./-])${name}(?![\\w/-])`).test(text)),
  ])]

  const MODES: Partial<HostOptions>[] = [{ mode: "plan" }, { mode: "bypass", unattended: true }]
  const CASES: Array<[string, Case]> = (["full", "compact"] as const).flatMap((profile) => (profile === "full" ? [200_000] : [32_768, 65_536, 131_072])
    .flatMap((context) => MODES.flatMap((options) => [false, true].map((agentflow): [string, Case] =>
      [`${profile} ${context}${options.unattended ? ", nobody there" : ""}${agentflow ? ", agentflow" : ""}`, { profile, context, options, agentflow, ask: "DISPATCH" }]))))
  CASES.push(["codex", { profile: "full", context: 200_000, info: { promptProfile: "openai-codex" }, ask: "DISPATCH" }], ["claude", { profile: "full", context: 200_000, info: { promptTemplate: "anthropic" }, agentflow: true, ask: "DISPATCH" }])

  test.each(CASES)("★ every tool a text names can be called: %s", async (_name, one) => {
    await first(one)
    for (let i = 0; i < 100 && server.requests.length < 3; i++) await Bun.sleep(5)
    // The main agent's first request, and the first one of the subagent it sent out
    const seen = new Map<string, Request>()
    for (const body of server.requests) { const request = read(body); if (!seen.has(request.system)) seen.set(request.system, request) }
    for (const { system, user, tools } of seen.values()) {
      const more = tools.find((tool) => tool.name === "more_tools")?.description ?? ""
      const reachable = (name: string) => tools.some((tool) => tool.name === name) || new RegExp(`\\b${name}\\b`).test(more)
      // The task's own words are the test's
      const texts = COMPACT_TEXTS ? [system, user, ...tools.map((tool) => JSON.stringify([tool.description, tool.parameters]))] : [system, user]
      expect(texts.flatMap((text) => named(text).filter((name) => !reachable(name)).map((name) => `${name} in: ${text.slice(0, 80)}`))).toEqual([])
    }
  })

  test("a skill of alfa's own names no tool that doesn't exist", () => {
    for (const skill of builtinSkills()) {
      for (const [, name] of skill.text.matchAll(/`([a-z_]+)` tool\b/g)) expect([skill.source, ALL.has(name!)]).toEqual([skill.source, true])
    }
  })
})
