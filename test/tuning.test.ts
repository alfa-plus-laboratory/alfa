/**
 * Sampling, thinking and effort on a Chat Completions request.
 *
 * Asserted on the request body: the SDK renames and drops fields on the way out, and a switch
 * that doesn't reach the server fails without a sound — the title of a session took a minute
 * of thinking, and nothing said why.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { ask, drain, LLAMA_PROPS, modelServer, registryFor, type ModelServer } from "./helpers/model-server.ts"
import { stream } from "../src/llm/stream.ts"
import { mapEffort } from "../src/llm/tuning.ts"
import { familyOf } from "../src/llm/family.ts"
import type { LLMRequest } from "../src/llm/types.ts"

let server: ModelServer | undefined
afterEach(() => { server?.stop(); server = undefined })

const VLLM = { "/v1/models": { data: [{ id: "x", owned_by: "vllm", max_model_len: 32_768 }] } }
type Options = Parameters<typeof registryFor>[1]

/** The request body, without what every request has */
async function sent(modelID: string, request: Partial<LLMRequest> = {}, options: Options = {}, get: Record<string, unknown> = VLLM): Promise<any> {
  server?.stop()
  server = modelServer({ get })
  const registry = registryFor(server, options)
  await registry.probe(`s/${modelID}`)
  await drain(stream(registry, ask({ modelID, ...request })))
  const { model, messages, stream: _, stream_options, max_tokens, ...rest } = server.bodies[0]
  return rest
}

const HOSTED: Options = { local: false }
const props = (caps: object, template = LLAMA_PROPS.chat_template) => ({ "/props": { ...LLAMA_PROPS, chat_template: template, chat_template_caps: { ...LLAMA_PROPS.chat_template_caps, ...caps } } })

describe("sampling", () => {
  test("★ an unknown model gets none: no temperature 0, the server's defaults apply", async () => {
    expect(await sent("some-model")).toEqual({})
    expect(await sent("some-model", {}, HOSTED)).toEqual({})
  })

  test("a known family gets its card's values, and others with thinking off", async () => {
    expect(await sent("Qwen/Qwen3.5-9B")).toMatchObject({ temperature: 0.6, top_p: 0.95, top_k: 20 })
    expect(await sent("Qwen/Qwen3.5-9B", { thinking: false })).toMatchObject({ temperature: 0.7, top_p: 0.8, top_k: 20 })
    expect(await sent("devstral-small-2")).toEqual({ temperature: 0.15 })
    expect(await sent("gpt-oss-20b")).toEqual({})
  })

  test("a hosted endpoint gets the standard fields only", async () => {
    expect(await sent("qwen/qwen3.5-397b", {}, HOSTED)).toEqual({ temperature: 0.6, top_p: 0.95 })
  })

  test("the user's values win, each field on its own, on every endpoint", async () => {
    const options = { models: { "qwen3.5-9b": { sampling: { temperature: 0.3, topK: 5, minP: 0.1 } } } }
    expect(await sent("qwen3.5-9b", {}, options)).toMatchObject({ temperature: 0.3, top_p: 0.95, top_k: 5, min_p: 0.1 })
    expect(await sent("qwen3.5-9b", {}, { ...options, ...HOSTED })).toEqual({ temperature: 0.3, top_p: 0.95, top_k: 5, min_p: 0.1 })
    expect(await sent("qwen3.5-9b", { sampling: { temperature: 0 } }, options)).toMatchObject({ temperature: 0, top_k: 5 })
  })

  test("★ no repetition penalty is ever added", async () => {
    for (const model of ["qwen4-35b", "qwen3.8-27b", "qwen3.6-27b", "qwen3.5-9b", "qwen3-coder-30b", "gemma-4-26b", "glm-4.7-flash"]) {
      for (const thinking of [true, false]) expect(JSON.stringify(await sent(model, { thinking }))).not.toMatch(/penalty|dry/)
    }
  })
})

describe("thinking", () => {
  test("★ off reaches the server", async () => {
    for (const model of ["qwen4-35b-a3b", "qwen3.5-9b", "gemma-4-31b", "glm-4.7-flash", "my-finetune"]) {
      const body = await sent(model, { thinking: false, effort: "high" })
      expect([model, body.chat_template_kwargs?.enable_thinking, body.reasoning_effort]).toEqual([model, false, undefined])
    }
    // The same switch, spelled as an effort
    expect((await sent("qwen3.5-9b", { effort: "none" })).chat_template_kwargs).toEqual({ enable_thinking: false })
    expect((await sent("m", { thinking: false }, {}, { "/api/ps": { models: [] } })).reasoning_effort).toBe("none")
  })

  test("a model that can't stop thinking gets the lowest effort instead", async () => {
    expect(await sent("gpt-oss-20b", { thinking: false })).toEqual({ reasoning_effort: "low" })
  })

  test("an unknown model on a hosted endpoint gets no field it may reject", async () => {
    expect(await sent("some-model", { thinking: false }, HOSTED)).toEqual({})
  })

  test("not asked about: nothing is switched", async () => {
    expect((await sent("qwen3.5-9b")).chat_template_kwargs).toBeUndefined()
  })

  test("llama.cpp: a share of the reply as the limit, and reports on reading the prompt", async () => {
    const budget = async (request: Partial<LLMRequest>, options: Options = {}) => (await sent("qwen3.5-2b", request, options, props({}))).reasoning_budget_tokens
    const body = await sent("qwen3.5-2b", {}, {}, props({}))
    expect(body).toMatchObject({ return_progress: true, reasoning_budget_tokens: Math.floor(6_144 * 0.4), reasoning_budget_message: expect.stringContaining("act now") })
    expect(await budget({ effort: "low" })).toBeLessThan(await budget({ effort: "high" }))
    expect(await budget({}, { models: { "qwen3.5-2b": { thinkingBudget: 700 } } })).toBe(700)
    expect(await budget({ thinking: false })).toBeUndefined()
    // Only this server knows the fields
    expect(await sent("qwen3.5-2b", {}, { models: { "qwen3.5-2b": { thinkingBudget: 700 } } })).toMatchObject({ thinking_token_budget: 700 })
    expect(Object.keys(await sent("qwen3.5-2b"))).not.toContain("return_progress")
  })

  test("earlier thinking is kept only where the template shows it to the model", async () => {
    const keeps = async (model: string, get?: Record<string, unknown>, options: Options = {}) => {
      const body = await sent(model, {}, options, get)
      return [registryFor(server!, options).resolve(`s/${model}`).info.keepReasoning, body.chat_template_kwargs]
    }
    expect(await keeps("qwen3.6-35b")).toEqual(["all", { preserve_thinking: true }])
    expect(await keeps("qwen4-35b")).toEqual(["all", undefined])
    expect(await keeps("glm-4.7-flash")).toEqual(["all", { clear_thinking: false }])
    expect(await keeps("gemma-4-26b")).toEqual(["loop", undefined])
    expect(await keeps("gpt-oss-20b")).toEqual(["loop", undefined])
    expect(await keeps("unknown", props({ supports_preserve_reasoning: true }, "plain"))).toEqual(["all", undefined])
    // The template of this file was changed: its name promises too much
    expect(await keeps("qwen4-35b", props({ supports_preserve_reasoning: false }))).toEqual(["loop", undefined])
    expect(await keeps("qwen3.6-35b", undefined, HOSTED)).toEqual(["loop", undefined])
  })
})

describe("effort", () => {
  test("the same level, else the next lower one, else the lowest", () => {
    expect(mapEffort("high", ["low", "high", "xhigh"])).toBe("high")
    expect(mapEffort("medium", ["off", "low", "high", "xhigh"])).toBe("low")
    expect(mapEffort("high", ["low", "medium", "xhigh"])).toBe("medium")
    expect(mapEffort("low", ["medium", "high"])).toBe("medium")
    expect(mapEffort("max", ["xhigh", "low", "high"])).toBe("xhigh")
    expect(mapEffort("max", [])).toBeUndefined()
  })

  test("★ levels: the server's list, then the family's, and as asked only if nobody knows", async () => {
    expect((await sent("qwen4-35b", { effort: "medium" })).reasoning_effort).toBe("low")
    expect((await sent("qwen3.8-27b", { effort: "high" })).reasoning_effort).toBe("medium")
    expect((await sent("mine", { effort: "max" }, {}, props({ supports_reasoning_effort: true, reasoning_effort_levels: ["xhigh", "low", "off"] }))).reasoning_effort).toBe("xhigh")
    expect((await sent("mine", { effort: "max" })).reasoning_effort).toBe("max")
    // A template without the setting: the name would be ignored, the budget is not
    expect((await sent("qwen3.5-2b", { effort: "high" }, {}, props({}))).reasoning_effort).toBeUndefined()
  })

  test("what is offered to the user, with none where thinking can be turned off", async () => {
    const offered = async (model: string, get?: Record<string, unknown>) => { await sent(model, {}, {}, get); return registryFor(server!).resolve(`s/${model}`).info }
    expect((await offered("qwen4-35b")).efforts).toEqual(["none", "low", "high", "xhigh"])
    expect((await offered("gpt-oss-20b")).efforts).toEqual(["low", "medium", "high"])
    expect((await offered("qwen3.5-2b", props({}))).efforts).toEqual(["none", "low", "medium", "high"])
    expect((await offered("qwen3.5-9b")).efforts).toEqual(["none"])
    expect(await offered("mystery")).toMatchObject({ supportsThinking: false })
    expect((await offered("mystery")).efforts).toBeUndefined()
  })
})

describe("extraBody and the answer's shape", () => {
  test("extraBody comes last and adds to our template arguments instead of replacing them", async () => {
    const options = { models: { "qwen3.6-27b": { extraBody: { chat_template_kwargs: { custom: 1 }, temperature: 0.9, cache_prompt: true } } } }
    expect(await sent("qwen3.6-27b", { thinking: false }, options)).toMatchObject({
      chat_template_kwargs: { enable_thinking: false, preserve_thinking: true, custom: 1 }, temperature: 0.9, cache_prompt: true,
    })
  })

  test("a schema is sent to a local server, and only for a request without tools", async () => {
    const jsonSchema = { name: "scores", schema: { type: "object", properties: { harm: { type: "integer" } } } }
    expect((await sent("m", { jsonSchema })).response_format).toEqual({ type: "json_schema", json_schema: { ...jsonSchema, strict: true } })
    expect((await sent("m", { jsonSchema }, HOSTED)).response_format).toBeUndefined()
  })
})

describe("familyOf", () => {
  test("by name, whatever is written around it", () => {
    const id = (name: string) => familyOf(name)?.id
    expect(["Qwen/Qwen4-35B-A3B", "qwen3.8:27b", "Qwen3.6-27B-GGUF", "qwen3.5-2b", "qwen3:8b", "Qwen3-Coder-30B", "google/gemma-4-26B-A4B-it", "openai/gpt-oss-120b", "Devstral-Small-2-24B", "GLM-4.7-Flash", "moonshotai/Kimi-K2-Instruct"].map(id))
      .toEqual(["qwen4", "qwen3.8", "qwen3.6", "qwen3", "qwen3", "qwen3-coder", "gemma4", "gpt-oss", "devstral", "glm", "kimi"])
    expect(["gpt-5.4", "llama-3.3-70b", "gemma-3-27b", "qwen2.5-coder", "claude-opus-5"].map(id)).toEqual([undefined, undefined, undefined, undefined, undefined])
  })
})
