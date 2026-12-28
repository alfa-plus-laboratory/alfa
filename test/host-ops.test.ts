/** `alfa host <op>` as the programs that use it see it: a process, JSON in, JSON out */
import { Database } from "bun:sqlite"
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sessionUUID } from "../src/host/stream-json.ts"
import { alfa, drive, scripted, type Wire } from "./helpers/driver.ts"

// Every test starts processes, and the machine may be busy
setDefaultTimeout(40_000)

const KEY = "sk-very-secret-0123456789abcdef"
const homes: string[] = [], servers: Array<{ stop(force?: boolean): unknown }> = []
afterAll(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true })
  for (const server of servers) void server.stop(true)
})

interface Home {
  dir: string
  config: string
  auth: string
  /** The answer, after the checks that hold for every op */
  op(name: string, args?: unknown): Promise<Wire>
}

function home(config?: unknown): Home {
  const dir = mkdtempSync(join(tmpdir(), "alfa-ops-")), settings = join(dir, "config", "alfa")
  homes.push(dir)
  mkdirSync(settings, { recursive: true })
  if (config !== undefined) writeFileSync(join(settings, "config.json"), typeof config === "string" ? config : JSON.stringify(config))
  return { dir, config: join(settings, "config.json"), auth: join(dir, "data", "alfa", "auth.json"), op: (name, args = {}) => op(dir, name, args) }
}

async function op(dir: string, name: string, args: unknown): Promise<Wire> {
  const { exit, stdout, stderr } = await run(dir, ["host", name], JSON.stringify(args))
  expect(stdout.endsWith("\n") && stdout.trim().split("\n").length === 1).toBe(true)
  expect(stdout + stderr).not.toContain(KEY)
  expect(stderr).toBe("")
  const answer = JSON.parse(stdout) as Wire
  expect(exit).toBe(answer["ok"] ? 0 : 1)
  return answer
}

async function run(dir: string, args: string[], stdin = ""): Promise<{ exit: number; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data") }
  for (const name of Object.keys(env)) if (/^ALFA_|_API_KEY$/.test(name)) delete env[name]
  const child = Bun.spawn([...alfa, ...args], { env, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { exit, stdout, stderr }
}

interface Served { url: string; seen: Array<{ path: string; auth: string | null }> }

/** A model server by its GET answers; anything else is a 404 */
function serve(paths: Record<string, unknown>, key?: string): Served {
  const seen: Served["seen"] = []
  const server = Bun.serve({ port: 0, idleTimeout: 60, async fetch(request) {
    const { pathname: path } = new URL(request.url), auth = request.headers.get("authorization")
    seen.push({ path, auth })
    const answer = paths[path]
    if (answer === undefined) return new Response("nothing here", { status: 404 })
    if (key !== undefined && auth !== `Bearer ${key}`) return new Response("{}", { status: 401 })
    if (typeof answer === "function") return await (answer as () => Promise<Response>)()
    return Response.json(answer)
  } })
  servers.push(server)
  return { url: `http://localhost:${server.port}`, seen }
}

// llama.cpp has the list at both addresses. A bare one is stored with the version, as everybody writes it
const llamaCpp = (context: number, extra: Wire = {}): Record<string, unknown> => ({
  "/models": { object: "list", data: [{ id: "small", owned_by: "llamacpp" }] },
  "/v1/models": { object: "list", data: [{ id: "small", owned_by: "llamacpp", meta: { n_ctx_train: 262_144 } }] },
  "/props": { build_info: "b1", default_generation_settings: { n_ctx: context }, modalities: { vision: true }, chat_template: "{% if enable_thinking %}", ...extra },
})
const plain = (models: Wire[]): Record<string, unknown> => ({ "/v1/models": { object: "list", data: models } })

test("an op nobody knows, or words behind one, is a usage error", async () => {
  for (const args of [["host"], ["host", "prob"], ["host", "probe", "now"]]) {
    const { exit, stdout, stderr } = await run(home().dir, args, "{}")
    expect([exit, stdout]).toEqual([2, ""])
    expect(stderr).toContain("probe|discover|configure")
  }
  expect(await home().op("discover", "no object")).toMatchObject({ ok: false, error: expect.stringMatching(/^bad_base_url/) })
  const { stdout } = await run(home().dir, ["host", "rename_session"], `{"api_key":"${KEY}"`)
  expect(JSON.parse(stdout)).toEqual({ ok: false, error: "bad_args: stdin is not JSON" })
})

describe("probe", () => {
  test("nothing set up yet is an answer, and leaves no trace", async () => {
    const bare = home(), { data } = await bare.op("probe")
    expect(data).toEqual({
      installed: true, version: expect.stringMatching(/^\d+\.\d+\.\d+/), path: expect.stringMatching(/^\//), home: join(bare.dir, "data", "alfa"), protocol: 1,
      configured: false, provider: "", provider_type: "", base_url: "", key_set: false, model: "", models: [], context: null, context_source: null, vision: null, error: "",
    })
    expect(existsSync(join(bare.dir, "data", "alfa", "sessions.db"))).toBe(false)
  })

  test("a broken configuration is named as such, without its contents", async () => {
    const { data } = await home(`{"model": "a/b", "note": "${KEY}",,}`).op("probe")
    expect(data).toMatchObject({ installed: true, configured: false, error: expect.stringMatching(/^config_unparseable: /) })
  })

  test("a model without its key is named, without a command for a shell the host's user may not have", async () => {
    const { data } = await home({ model: "far/m", providers: { far: { type: "openai-chat", baseURL: "https://far.invalid/v1", models: { m: {} } } } }).op("probe")
    expect(data).toMatchObject({ configured: false, model: "far/m", error: 'No API key for provider "far".' })
  })

  test("★ the window the server runs with counts, whether it has more or less since, and a server that is off doesn't undo the setup", async () => {
    const server = serve(llamaCpp(32_768)), bench = home()
    await bench.op("configure", { provider: { id: "desk", base_url: `${server.url}/v1`, no_key: true }, model: "small" })
    const smaller = serve(llamaCpp(16_384)), larger = serve(llamaCpp(65_536))
    writeFileSync(bench.config, readFileSync(bench.config, "utf8").replace(server.url, larger.url))
    expect((await bench.op("probe")).data).toMatchObject({ context: 65_536, context_source: "server" })
    writeFileSync(bench.config, readFileSync(bench.config, "utf8").replace(larger.url, smaller.url))
    expect((await bench.op("probe")).data).toMatchObject({
      configured: true, provider: "desk", provider_type: "openai-chat", base_url: `${smaller.url}/v1`, key_set: false, model: "desk/small", models: ["desk/small"],
      context: 16_384, context_source: "server", vision: true, error: "",
    })
    writeFileSync(bench.config, readFileSync(bench.config, "utf8").replace(smaller.url, "http://127.0.0.1:9"))
    expect((await bench.op("probe")).data).toMatchObject({ configured: true, context: 32_768, context_source: "default", error: expect.stringMatching(/^unreachable: /) })
  })
})

describe("discover", () => {
  test("llama.cpp: the address gets its /v1, the window is the one in use, thinking can be off", async () => {
    const server = serve(llamaCpp(40_960))
    const { data } = await home().op("discover", { type: "openai-chat", base_url: `${server.url}/`, api_key: "" })
    expect(data).toEqual({ base_url: `${server.url}/v1`, server: "llama.cpp", models: [{ id: "small", context: 40_960, vision: true, efforts: expect.arrayContaining(["none"]) }], latency_ms: expect.any(Number) })
  })

  test("others: what they say, and null for what they don't", async () => {
    const server = serve(plain([{ id: "big", owned_by: "vllm", max_model_len: 65_536 }, { id: "eyes", owned_by: "vllm", architecture: { input_modalities: ["text", "image"] } }]), KEY)
    const { data } = await home().op("discover", { base_url: `${server.url}/v1`, api_key: KEY })
    expect(data).toMatchObject({ server: "vllm", models: [{ id: "big", context: 65_536, vision: null }, { id: "eyes", context: null, vision: true }] })
  })

  test("each way to fail has its own code", async () => {
    const page = serve({ "/v1/models": () => Promise.resolve(new Response("<html>", { headers: { "content-type": "text/html" } })) })
    const moved = serve({ "/v1/models": () => Promise.resolve(Response.redirect("http://localhost:9/v1/models")) })
    const locked = serve(plain([{ id: "x" }]), "another key")
    const code = async (base_url: string, extra: Wire = {}) => (/^\w+/.exec((await home().op("discover", { base_url, ...extra }))["error"]) ?? [])[0]
    expect(await Promise.all([
      code("http://127.0.0.1:9/v1"), code(`${page.url}/v1`), code(`${moved.url}/v1`), code(`${locked.url}/v1`, { api_key: KEY }), code(`${locked.url}/v1`),
      code("ftp://localhost"), code(`http://user:${KEY}@localhost/v1`), code("localhost:8080"), code(`${page.url}/v1`, { api_key: "ключ" }), code(page.url, { type: "smtp" }),
    ])).toEqual(["unreachable", "not_openai", "not_openai", "auth_failed", "auth_failed", "bad_base_url", "bad_base_url", "bad_base_url", "bad_key", "bad_provider"])
  })

  test("a key that is stored is never sent for a question from outside", async () => {
    const server = serve(plain([{ id: "x", max_model_len: 65_536 }]), KEY), bench = home()
    expect((await bench.op("configure", { provider: { id: "desk", base_url: `${server.url}/v1`, api_key: KEY }, model: "x" })).ok).toBe(true)
    server.seen.length = 0
    expect((await bench.op("discover", { base_url: `${server.url}/v1` })).error).toStartWith("auth_failed")
    expect(server.seen.every((one) => one.auth === null)).toBe(true)
  })
})

describe("configure", () => {
  const read = (path: string): Wire => JSON.parse(readFileSync(path, "utf8")) as Wire

  test("stores what was chosen, the key apart, and leaves the rest alone: what a server of one's own says is no choice", async () => {
    const server = serve(llamaCpp(32_768), KEY)
    const bench = home({ language: { interface: "ja" }, providers: { other: { type: "openai-chat", baseURL: "http://localhost:1/v1", models: { m: {} } } } })
    const { data } = await bench.op("configure", { provider: { id: "desk", type: "openai-chat", base_url: server.url, api_key: KEY }, model: "small", max_output: 4_096 })
    expect(data).toEqual({ provider: "desk", model: "desk/small", models: expect.arrayContaining(["desk/small"]), key_set: true, warning: null })
    const config = read(bench.config)
    expect(config).toMatchObject({
      language: { interface: "ja" }, model: "desk/small",
      providers: { other: { models: { m: {} } }, desk: { type: "openai-chat", baseURL: `${server.url}/v1`, models: {} } },
    })
    expect(config["providers"].desk.models).toEqual({ small: { limit: { output: 4_096 } } })
    expect(JSON.stringify(config)).not.toContain(KEY)
    expect(read(bench.auth)).toMatchObject({ desk: { apiKey: KEY } })
    expect((await bench.op("probe")).data).toMatchObject({ configured: true, key_set: true, error: "" })
  })

  test("★ says nothing about permissions: the mode somebody wrote into the file is there afterwards", async () => {
    const server = serve(llamaCpp(32_768))
    for (const [before, after] of [[{ permission: "default" }, { permission: "default" }], [{ permission: "default", permissionModes: 2 }, { permission: "default", permissionModes: 2 }], [{ permission: "confirm" }, { permission: "confirm" }], [{}, {}]]) {
      const bench = home(before)
      expect((await bench.op("configure", { provider: { id: "desk", type: "openai-chat", base_url: server.url, no_key: true }, model: "small" })).data).toMatchObject({ model: "desk/small" })
      const { permission, permissionModes } = read(bench.config)
      expect(permission).toBe(after!.permission)
      if (after!.permission === "default") expect(permissionModes).toBe(after!.permissionModes)
    }
  })

  test("the stored key stays with its address: kept there, dropped elsewhere, removed on request", async () => {
    const first = serve(plain([{ id: "x", max_model_len: 65_536 }]), KEY), second = serve(plain([{ id: "x", max_model_len: 65_536 }])), bench = home()
    const set = (base: string, extra: Wire = {}) => bench.op("configure", { provider: { id: "desk", base_url: base, ...extra }, model: "x" })
    expect((await set(`${first.url}/v1`, { api_key: KEY })).data).toMatchObject({ key_set: true })
    expect((await set(`${first.url}/v1`)).data).toMatchObject({ key_set: true, warning: null })
    expect((await set(`${second.url}/v1`)).data).toMatchObject({ key_set: false, warning: null })
    expect(second.seen.every((one) => one.auth === null)).toBe(true)
    expect(readFileSync(bench.auth, "utf8")).not.toContain(KEY)
    await set(`${first.url}/v1`, { api_key: KEY })
    expect((await bench.op("configure", { provider: { id: "desk", base_url: `${first.url}/v1`, no_key: true }, model: "x", context: 65_536 })).data).toMatchObject({ key_set: false, warning: expect.stringMatching(/^auth_failed/) })
    expect(readFileSync(bench.auth, "utf8")).not.toContain(KEY)
  })

  test("a server that is off is configured with a warning, if the window is given", async () => {
    const bench = home(), provider = { id: "desk", base_url: "http://127.0.0.1:9/v1", no_key: true }
    expect((await bench.op("configure", { provider, model: "x" })).error).toStartWith("unreachable")
    expect(existsSync(bench.config)).toBe(false)
    expect((await bench.op("configure", { provider, model: "x", context: 32_768, vision: false })).data).toMatchObject({ model: "desk/x", warning: expect.stringMatching(/^unreachable/) })
    expect(read(bench.config)["providers"].desk.models.x).toEqual({ limit: { context: 32_768, output: 8_192 }, images: false })
  })

  test("★ a window is asked for only where one would help: a wrong key or address is named instead", async () => {
    const locked = serve(plain([{ id: "x" }]), "another key"), silent = serve(plain([{ id: "x" }])), listless = serve({}), bench = home()
    const code = async (base_url: string, extra: Wire = {}) => (/^\w+/.exec((await bench.op("configure", { provider: { id: "desk", base_url, ...extra }, model: "x" }))["error"]) ?? [])[0]
    expect(await Promise.all([
      code(`${locked.url}/v1`, { api_key: KEY }), code("http://127.0.0.1:9/v1", { no_key: true }), code(`${silent.url}/v1`), code(`${listless.url}/v1`),
    ])).toEqual(["auth_failed", "unreachable", "need_context", "need_context"])
    expect(existsSync(bench.config)).toBe(false)
  })

  test("★ whether a server takes images is asked at every start, and stored only if somebody chose it", async () => {
    const seeing = serve(llamaCpp(32_768)), blind = serve(llamaCpp(32_768, { modalities: { vision: false } })), bench = home()
    const provider = { id: "desk", base_url: `${seeing.url}/v1`, no_key: true }
    const vision = async (): Promise<unknown> => (await bench.op("probe")).data.vision
    const move = (from: string, to: string) => writeFileSync(bench.config, readFileSync(bench.config, "utf8").replace(from, to))
    await bench.op("configure", { provider, model: "small" })
    expect(await vision()).toBe(true)
    move(seeing.url, blind.url)
    expect(await vision()).toBe(false)
    move(blind.url, seeing.url)
    await bench.op("configure", { provider, model: "small", vision: false })
    expect([read(bench.config)["providers"].desk.models.small, await vision()]).toEqual([{ images: false }, false])
    // One with a key is no exception: what it says today isn't the caller's word
    const far = serve(plain([{ id: "eyes", max_model_len: 65_536, architecture: { input_modalities: ["text", "image"] } }]), KEY)
    expect((await bench.op("configure", { provider: { id: "far", base_url: `${far.url}/v1`, api_key: KEY }, model: "eyes" })).ok).toBe(true)
    expect(read(bench.config)["providers"].far.models.eyes).not.toHaveProperty("images")
  })

  test("★ a window larger than the server's: the server's counts, today's and tomorrow's, and the caller is told", async () => {
    const server = serve(llamaCpp(32_768)), larger = serve(llamaCpp(65_536)), bench = home()
    const { data } = await bench.op("configure", { provider: { id: "desk", base_url: `${server.url}/v1`, no_key: true }, model: "small", context: 200_000, max_output: 4_096 })
    expect(data.warning).toMatch(/^window: .*32768 tokens, so that is what counts/)
    expect(read(bench.config)["providers"].desk.models.small).toEqual({ limit: { output: 4_096 } })
    expect((await bench.op("probe")).data).toMatchObject({ context: 32_768, context_source: "server" })
    writeFileSync(bench.config, readFileSync(bench.config, "utf8").replace(server.url, larger.url))
    expect((await bench.op("probe")).data).toMatchObject({ context: 65_536, context_source: "server" })
    // A smaller one is a choice, and stays
    await bench.op("configure", { provider: { id: "desk", base_url: `${server.url}/v1`, no_key: true }, model: "small", context: 20_000 })
    expect((await bench.op("probe")).data).toMatchObject({ context: 20_000, context_source: "config" })
  })

  test("what can't work is refused with nothing written", async () => {
    const server = serve(llamaCpp(32_768)), tiny = serve(llamaCpp(4_096)), bench = home()
    const provider = { id: "desk", base_url: `${server.url}/v1`, no_key: true }
    expect((await bench.op("configure", { provider, model: "large", context: 32_768 })).data).toMatchObject({ warning: "model_not_found: large" })
    const before = readFileSync(bench.config, "utf8")
    const code = async (args: Wire) => (/^\w+/.exec((await bench.op("configure", { provider, model: "small", ...args }))["error"]) ?? [])[0]
    expect(await Promise.all([
      code({ model: " " }), code({ model: "a b" }), code({ context: 100 }), code({ context: "many" }), code({ context: 32_768, max_output: 40_000 }),
      code({ provider: { ...provider, id: "../x" } }), code({ provider: { ...provider, base_url: "" } }), code({ provider: { ...provider, base_url: tiny.url } }),
    ])).toEqual(["need_model", "bad_model", "bad_context", "bad_context", "bad_context", "bad_provider", "bad_base_url", "bad_context"])
    expect(readFileSync(bench.config, "utf8")).toBe(before)
  })

  test("a configuration that can't be read is not written over", async () => {
    const broken = '{"model": oops', bench = home(broken)
    expect((await bench.op("configure", { provider: { id: "desk", base_url: "http://127.0.0.1:9/v1", no_key: true }, model: "x", context: 32_768 })).error).toStartWith("config_unparseable")
    expect(readFileSync(bench.config, "utf8")).toBe(broken)
  })
})

test("★ a session that can't start for want of a model ends with a word a host knows, a person gets the command", async () => {
  const driven = ["--input-format", "stream-json", "--output-format", "stream-json"]
  for (const config of [{}, { model: "gone/m" }, { model: "bare/m", providers: { bare: { type: "openai-chat", baseURL: "http://localhost:9/v1" } } }]) {
    const { dir } = home(config)
    const [host, prompt, person] = await Promise.all([run(dir, driven), run(dir, ["-p", "hi", "--output-format", "json"]), run(dir, ["-p", "hi"])])
    for (const { exit, stderr } of [host, prompt]) expect([exit, stderr.trim().split("\n")]).toEqual([1, [expect.stringMatching(/^not_configured: \S/)]])
    expect([person.exit, person.stderr]).toEqual([1, expect.stringContaining("auth login")])
  }
})

describe("sessions", () => {
  /** A database as 0.19 left it: ids with a prefix, no word about where a title is from */
  function old(dir: string): string {
    const data = join(dir, "data", "alfa"), path = join(data, "sessions.db")
    mkdirSync(data, { recursive: true })
    const db = new Database(path)
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, parent_id TEXT) STRICT;
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK (role IN ('user','assistant')), parent_id TEXT, finish TEXT, time_created INTEGER NOT NULL, time_completed INTEGER, data TEXT NOT NULL) STRICT;
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE, session_id TEXT NOT NULL, type TEXT NOT NULL, tool_call_id TEXT, tool_name TEXT, tool_status TEXT, time_created INTEGER NOT NULL, data TEXT NOT NULL) STRICT;`)
    let at = 1_700_000_000_000
    const session = (id: string, title: string, parent: string | null = null) => db.query("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)").run(id, title, "/srv/project", at, at, parent)
    const message = (sessionID: string, id: string, role: "user" | "assistant", text: string, tokens?: Wire) => {
      at += 1_000
      const base = { id, sessionID, role, timeCreated: at }
      const info = role === "user" ? { ...base, model: { providerID: "stub", modelID: "m" } } : { ...base, parentID: "", providerID: "stub", modelID: "m", cost: 0, finish: "stop", timeCompleted: at }
      db.query("INSERT INTO message VALUES (?, ?, ?, NULL, NULL, ?, NULL, ?)").run(id, sessionID, role, at, JSON.stringify(info))
      const part = (partID: string, type: string, data: Wire) => db.query("INSERT INTO part VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?)").run(partID, id, sessionID, type, at, JSON.stringify({ id: partID, sessionID, messageID: id, type, timeCreated: at, ...data }))
      part(`prt_${id}`, "text", { text })
      if (tokens) part(`prt_${id}_end`, "step-finish", { finishReason: "stop", cost: 0, tokens })
      db.query("UPDATE session SET time_updated = ? WHERE id = ?").run(at, sessionID)
    }
    const tokens = { input: 100, output: 20, reasoning: 0, cache: { read: 40, write: 0 } }
    session("ses_old", "What does this do?")
    for (let turn = 0; turn < 6; turn++) {
      message("ses_old", `msg_u${turn}`, "user", turn === 0 ? "What does this do?" : `question ${turn}`)
      message("ses_old", `msg_a${turn}`, "assistant", `answer ${turn} ${"x".repeat(900)}`, tokens)
    }
    session("ses_child", "Find it", "ses_old")
    message("ses_child", "msg_cu", "user", "brief")
    message("ses_child", "msg_ca", "assistant", "found", tokens)
    session("ses_named", "Colours of the logo")
    message("ses_named", "msg_nu", "user", "Look at the logo please")
    message("ses_named", "msg_na", "assistant", "done", tokens)
    session("ses_empty", "")
    db.close()
    return path
  }

  test("several processes can open an old database at the same moment", async () => {
    const bench = home()
    old(bench.dir)
    const answers = await Promise.all(Array.from({ length: 6 }, () => bench.op("list_sessions")))
    for (const answer of answers) expect(answer["data"]).toHaveLength(2)
  })

  test("old ids are shown as UUIDs, which every op and --resume take back", async () => {
    const bench = home(), path = old(bench.dir), id = sessionUUID("ses_old")
    const { data: listed } = await bench.op("list_sessions", {})
    expect(listed).toEqual([
      { session_id: sessionUUID("ses_named"), path: `${path}#${sessionUUID("ses_named")}`, cwd: "/srv/project", entrypoint: "cli", title: "Colours of the logo", title_source: "ai", last_prompt: "Look at the logo please", mtime: 1_700_000_016, size: expect.any(Number) },
      { session_id: id, path: `${path}#${id}`, cwd: "/srv/project", entrypoint: "cli", title: "What does this do?", title_source: "prompt", last_prompt: "question 5", mtime: 1_700_000_012, size: expect.any(Number) },
    ])
    expect(((await bench.op("list_sessions", { limit: 1 }))["data"] as Wire[]).map((one) => one["title"])).toEqual(["Colours of the logo"])
    expect(((await bench.op("list_sessions", { limit: 1, include: [id] }))["data"] as Wire[]).map((one) => one["session_id"])).toEqual([sessionUUID("ses_named"), id])

    expect((await bench.op("rename_session", { session_id: id, title: "  The  first one " }))["data"]).toEqual({ title: "The first one" })
    expect(((await bench.op("list_sessions"))["data"] as Wire[])[1]).toMatchObject({ title: "The first one", title_source: "custom", mtime: 1_700_000_012 })

    const { data } = await bench.op("delete_session", { session_id: id })
    expect(data).toEqual({ removed: [`${path}#${id}`, `${path}#${sessionUUID("ses_child")}`] })
    expect((await bench.op("delete_session", { session_id: id }))["data"]).toEqual({ removed: [] })
    expect((await bench.op("read_transcript", { path: `${path}#${id}` }))["error"]).toStartWith("not_found")
    expect((await bench.op("read_transcript", { path: `/etc/passwd#${id}` }))["error"]).toStartWith("bad_path")
  })

  test("pages go backwards from the end without a gap, whatever fits on one", async () => {
    const bench = home(), path = `${old(bench.dir)}#${sessionUUID("ses_old")}`
    const { data: all } = await bench.op("read_transcript", { path })
    expect(all).toMatchObject({ start: 0, size: 12, has_more: false })
    // How hosts ask for the newest page. It was an empty one, and every session looked blank
    for (const before of [0, -1, null]) expect((await bench.op("read_transcript", { path, before }))["data"]).toEqual(all)
    expect(all["records"].filter((line: Wire) => line["type"] === "user").map((line: Wire) => line["message"].content[0].text)).toEqual(["What does this do?", "question 1", "question 2", "question 3", "question 4", "question 5"])
    for (const max_bytes of [1, 3_000]) {
      let before: number | undefined
      const pages: Wire[][] = []
      while (before !== 0) {
        const { data } = await bench.op("read_transcript", { path, max_bytes, ...(before === undefined ? {} : { before }) })
        expect(data["start"]).toBeLessThan(before ?? 13)
        expect(data["has_more"]).toBe(data["start"] > 0)
        pages.unshift(data["records"])
        before = data["start"]
      }
      expect(pages.length).toBeGreaterThan(2)
      expect(pages.flat()).toEqual(all["records"])
    }
  })

  test("usage: a subagent's belongs to the session, a copy's is not paid for twice", async () => {
    const bench = home(), path = old(bench.dir), { data } = await bench.op("usage_scan", { budget_ms: 5_000 })
    const hour = Math.floor(1_700_000_002_000 / 3_600_000)
    expect(data).toMatchObject({ files: 2, pending_bytes: 0, oldest: 1_700_000_002, models: ["stub/m"] })
    const row = data["sessions"].find((one: Wire) => one["session_id"] === sessionUUID("ses_old"))
    // [hour, model, requests, input without the cached part, output, cache read, cache written]
    expect(row).toMatchObject({ title: "What does this do?", cwd: "/srv/project", entrypoint: "cli", last: 1_700_000_014 })
    const titles = (list: Wire[]) => Object.fromEntries(list.map((one) => [one["session_id"], [one["title"], one["title_source"]]]))
    expect(titles(data["sessions"])).toEqual(titles((await bench.op("list_sessions"))["data"]))
    expect(row["rows"]).toEqual([[hour, 0, 7 * 60, 7 * 20, 7 * 40, 0, 0, 0]])
    // What --fork-session stores: the same requests under another session
    const db = new Database(path)
    db.exec(`INSERT INTO session (id, title, directory, time_created, time_updated) VALUES ('ses_copy', '', '/srv/project', 1700000099000, 1700000099000);
      INSERT INTO message SELECT 'copy_' || id, 'ses_copy', role, parent_id, finish, time_created, time_completed, data FROM message WHERE session_id = 'ses_old';
      INSERT INTO part SELECT 'copy_' || id, 'copy_' || message_id, 'ses_copy', type, tool_call_id, tool_name, tool_status, time_created, data FROM part WHERE session_id = 'ses_old';`)
    db.close()
    expect((await bench.op("usage_scan"))["data"]["sessions"]).toEqual(data["sessions"])
  })

  test("what a host ran: found under the host's id, marked, and never deleted while it is open", async () => {
    const { bench } = scripted(() => ({ text: "Hello." })), id = crypto.randomUUID()
    const d = drive(bench, ["--session-id", id])
    const uuid = d.user("Say hello")
    await d.result()
    const [row] = (await op(bench.dir, "list_sessions", {}))["data"]
    expect(row).toMatchObject({ session_id: id, entrypoint: "host", cwd: bench.root, last_prompt: "Say hello" })
    expect(await op(bench.dir, "delete_session", { session_id: id })).toEqual({ ok: false, error: expect.stringMatching(/^in_use: process \d+/) })
    const { data } = await op(bench.dir, "read_transcript", { path: row["path"] })
    // The history is the stream: same ids, same contents
    const inStream = (type: string) => d.lines.filter((line) => line["type"] === type).map((line) => line["uuid"])
    expect(data["records"].filter((line: Wire) => line["type"] === "user").map((line: Wire) => line["uuid"])).toEqual([uuid])
    expect(data["records"].filter((line: Wire) => line["type"] === "assistant").map((line: Wire) => line["uuid"])).toEqual(inStream("assistant"))
    await d.end()
    expect((await op(bench.dir, "delete_session", { session_id: id }))["data"]).toEqual({ removed: [row["path"]] })
  })
})
