/**
 * Verifies the multi-provider config contract without network access; real protocol
 * requests are acceptance-tested separately against a PTY stub server.
 */
import { test, expect } from "bun:test"
import { resolveProviders, buildRegistry } from "../src/llm/setup.ts"
import { configureProvider } from "../src/cli/providers.ts"
import { InputCancelled } from "../src/cli/secret-input.ts"
import { loadConfig } from "../src/config/config.ts"
import { loadAuth } from "../src/config/auth.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { finish, LLAMA_MODELS, LLAMA_PROPS, modelServer, text } from "./helpers/model-server.ts"
test("named endpoint source, disabled state and keyless local models are each preserved", () => {
  const config = { providers: { local: { type:"openai-chat" as const, baseURL:"http://127.0.0.1:11434/v1", noKey:true, models:{ enabled:{}, disabled:{disabled:true} } }, off:{type:"anthropic" as const,disabled:true} } }
  expect(resolveProviders({config,env:{}}).some(p=>p.id==="off")).toBe(false)
  const effective=resolveProviders({config,env:{ALFA_BASE_URL_LOCAL:"http://localhost:1234/v1"}}).find(p=>p.id==="local")!
  expect(effective.baseURLSource).toBe("env");expect(effective.source).toBe("none")
  const registry=buildRegistry({config,env:{}})
  expect(registry.resolve("local/enabled").info.ref.modelID).toBe("enabled")
  expect(()=>registry.resolve("local/disabled")).toThrow("disabled")
  expect(registry.catalog()).not.toContain("local/disabled")
})
test("a failed connection test saves no provider or credentials, and the error doesn't echo the key", async () => {
  const dir=mkdtempSync(join(tmpdir(),"alfa-provider-"))
  const previousConfig=process.env.XDG_CONFIG_HOME,previousData=process.env.XDG_DATA_HOME
  process.env.XDG_CONFIG_HOME=join(dir,"config");process.env.XDG_DATA_HOME=join(dir,"data")
  const original=globalThis.fetch
  globalThis.fetch=(async()=>new Response('{"error":{"message":"reflected-secret-key-123456"}}',{status:401,headers:{"content-type":"application/json"}})) as unknown as typeof fetch
  const answers=["fixture","http://127.0.0.1:1234/v1","reflected-secret-key-123456","test",""]
  const choices=["custom","openai-chat","key","test","cancel"]
  let protocolLabels: string[] = [], protocolDefault = ""
  try {
    expect(await configureProvider({
      ask:async()=> { if(!answers.length) throw new Error("unexpected input"); return answers.shift()! },
      choose:async(_label, options, current)=> {
        if (options.some(option => option.value === "custom")) {
          expect(options.map(option => option.value)).toEqual(["anthropic", "openai", "local", "custom"])
        }
        if (options.some(option => option.value === "openai-responses")) {
          protocolLabels = options.map(option => option.label)
          protocolDefault = current ?? ""
        }
        if(!choices.length) throw new Error("unexpected choice"); return choices.shift()!
      }, say(){},
    })).toBeUndefined()
    expect(loadConfig()).toEqual({});expect(loadAuth()).toEqual({})
    expect(protocolLabels).toEqual([
      "OpenAI-compatible (Responses API)",
      "Anthropic-compatible (Anthropic API)",
      "Chat Completions (OpenAI-compatible)",
    ])
    expect(protocolDefault).toBe("openai-responses")
  } finally {
    globalThis.fetch=original
    if(previousConfig===undefined)delete process.env.XDG_CONFIG_HOME;else process.env.XDG_CONFIG_HOME=previousConfig
    if(previousData===undefined)delete process.env.XDG_DATA_HOME;else process.env.XDG_DATA_HOME=previousData
    rmSync(dir,{recursive:true,force:true})
  }
})


test("a model server on another machine of the network can be set up without a key, a public one can't", async () => {
  const asked = async (address: string): Promise<string[]> => {
    const answers = ["fixture", address], choices = ["custom", "openai-chat"]
    let offered: string[] = []
    await configureProvider({
      choose: async (_label, options) => { if (choices.length) return choices.shift()!; offered = options.map(option => option.value); throw new Error("stop") },
      ask: async () => { if (answers.length) return answers.shift()!; throw new Error("stop") }, say() {},
    }).catch(() => {})
    return offered
  }
  expect(await asked("http://10.0.0.5:8080/v1")).toEqual(["none", "key"])
  expect(await asked("http://gpu.lan:8080/v1")).toEqual(["none", "key"])
  expect(await asked("https://models.example.com/v1")).toEqual([])
})

test("a local server is picked by its name, llama.cpp included, and comes with its port", async () => {
  let offered: string[] = [], used = ""
  const choices = ["local", "http://127.0.0.1:8080/v1"]
  await configureProvider({
    choose: async (_label, options) => {
      if (options.some(option => option.value === "other")) offered = options.map(option => `${option.label} ${option.description}`)
      if (!choices.length) throw new Error("stop")
      return choices.shift()!
    },
    ask: async () => "", say: (text) => { used += text },
  }).catch(() => {})
  expect(offered.slice(0, 4)).toEqual(["llama.cpp http://127.0.0.1:8080/v1", "Ollama http://127.0.0.1:11434/v1", "LM Studio http://127.0.0.1:1234/v1", "vLLM http://127.0.0.1:8000/v1"])
  expect(used).toContain("Chat Completions (OpenAI-compatible)\nhttp://127.0.0.1:8080/v1")
})

test("Esc in the middle goes back to the choice of a provider, as the screen says, and Ctrl-C leaves", async () => {
  const lists: string[] = [], said: string[] = []
  // local, another address, then Esc at its name; the second time Ctrl-C there
  const steps = ["local", "other", "local", "other"], leave = [new InputCancelled(true), new InputCancelled()]
  await expect(configureProvider({
    choose: async (label) => { lists.push(label); return steps.shift()! },
    ask: async () => { throw leave.shift()! }, say: (text) => { said.push(text) },
  }, undefined, { startup: true })).rejects.toBeInstanceOf(InputCancelled)
  expect(lists).toEqual(["Provider", "Which server?", "Provider", "Which server?"])
})

test("a local server at another address isn't asked for its protocol", async () => {
  const labels: string[] = [], choices = ["local", "other"]
  await configureProvider({
    choose: async (label) => { labels.push(label); if (!choices.length) throw new Error("stop"); return choices.shift()! },
    ask: async (label) => { labels.push(label); return label.startsWith("API address") ? "http://10.0.0.5:9000/v1" : "" }, say() {},
  }).catch(() => {})
  expect(labels).toEqual(["Provider", "Which server?", "Connection name [local]", "API address, such as http://127.0.0.1:8080/v1", "Does this server need a key?"])
})

test("the window offered for a server of one's own is the one it runs with", async () => {
  const server = modelServer({ get: { "/v1/models": LLAMA_MODELS, "/props": { ...LLAMA_PROPS, default_generation_settings: { n_ctx: 49_152 } } } })
  const answers = ["fixture", server.url], choices = ["custom", "openai-chat", "none", "qwen3.5-2b"], labels: string[] = []
  await configureProvider({
    choose: async () => choices.shift() ?? "cancel",
    ask: async (label) => { labels.push(label); return answers.shift() ?? "" }, say() {},
  }).finally(() => server.stop())
  expect(labels.at(-1)).toContain("[49152]")
})

test("★ setup tests the window behind the test request: Ollama only knows it once the model is loaded", async () => {
  let loaded = false, window = 4_096
  const server = modelServer({
    get: { "/v1/models": { data: [{ id: "tiny" }] }, "/api/ps": () => Response.json({ models: loaded ? [{ name: "tiny", model: "tiny", context_length: window }] : [] }) },
    post: { "/api/show": () => ({ capabilities: [] }) },
    chat: () => { loaded = true; return [text("ok"), finish()] },
  })
  const dir = mkdtempSync(join(tmpdir(), "alfa-provider-")), before = { config: process.env.XDG_CONFIG_HOME, data: process.env.XDG_DATA_HOME }
  process.env.XDG_CONFIG_HOME = join(dir, "config"); process.env.XDG_DATA_HOME = join(dir, "data")
  const answers = ["fixture", server.url], said: string[] = []
  const choices = ["custom", "openai-chat", "none", "tiny", "test", "test", "default"]
  try {
    expect(await configureProvider({
      choose: async () => {
        // Back in the form, with nothing saved. The user starts the server with more
        if (choices.length === 2) { expect(loadConfig()).toEqual({}); window = 32_768 }
        return choices.shift() ?? "cancel"
      },
      ask: async () => answers.shift() ?? "", say: (line) => { said.push(line) },
    }, undefined, { startup: true })).toBe("fixture/tiny")
    expect(said.join("\n")).toContain("fixture/tiny has a context window of 4096 tokens. alfa needs at least 16384. Start the server with a larger one: OLLAMA_CONTEXT_LENGTH=32768 ollama serve")
    expect(loadConfig().model).toBe("fixture/tiny")
    // Neither the window nor whether it takes images: nobody chose that, and the server is asked at every start
    expect(loadConfig().providers!["fixture"]!.models).toEqual({ tiny: { disabled: false } })
  } finally {
    server.stop()
    for (const [key, value] of [["XDG_CONFIG_HOME", before.config], ["XDG_DATA_HOME", before.data]] as const) value === undefined ? delete process.env[key] : process.env[key] = value
    rmSync(dir, { recursive: true, force: true })
  }
})

test("official provider setup reaches the optional context-window prompt without repeated advanced protocol prompts", async () => {
  const dir=mkdtempSync(join(tmpdir(),"alfa-provider-"))
  const previousConfig=process.env.XDG_CONFIG_HOME,previousData=process.env.XDG_DATA_HOME
  process.env.XDG_CONFIG_HOME=join(dir,"config");process.env.XDG_DATA_HOME=join(dir,"data")
  const originalFetch = globalThis.fetch
  // Discovery failure must still permit a manually supplied model ID, without calling
  // a real endpoint or introducing another vendor preset just for this fixture.
  globalThis.fetch = Object.assign(async () => new Response("not found", { status: 404 }), { preconnect: originalFetch.preconnect })
  const answers = ["fixture-provider", "fake-provider-key-for-regression", "fixture-model"]
  const choices = ["anthropic", "continue"]
  const prompts: Array<{ label: string; secret?: boolean }> = [], lines: string[] = []
  try {
    await expect(configureProvider({
      choose: async () => { if (!choices.length) throw new Error("unexpected menu"); return choices.shift()! },
      ask: async (label, secret) => {
        prompts.push({ label, secret })
        if (label.includes("Context window")) {
          expect(label).toContain("[256000]")
          throw new Error("stop before any network test")
        }
        if (!answers.length) throw new Error("unexpected prompt")
        return answers.shift()!
      }, say: text => { lines.push(text) },
    })).rejects.toThrow("stop before any network test")
    expect(lines.join("\n")).toContain("https://api.anthropic.com/v1")
    expect(prompts.find(p => p.label.includes("API key"))?.secret).toBe(true)
    expect(prompts.some(p => p.label.includes("Context window"))).toBe(true)
    expect(prompts.some(p => p.label.includes("Authentication header"))).toBe(false)
  } finally {
    globalThis.fetch = originalFetch
    if(previousConfig===undefined)delete process.env.XDG_CONFIG_HOME;else process.env.XDG_CONFIG_HOME=previousConfig
    if(previousData===undefined)delete process.env.XDG_DATA_HOME;else process.env.XDG_DATA_HOME=previousData
    rmSync(dir,{recursive:true,force:true})
  }
})
