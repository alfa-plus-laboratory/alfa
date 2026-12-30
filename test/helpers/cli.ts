/**
 * The real CLI against a scripted Chat Completions server.
 *
 * Most defects between the stream, the store and the exit code raise no error inside the
 * process, so the check has to be the outcome a caller sees: what went over the wire, what
 * is on disk, how the process ended. Every run gets its own config and data directories.
 */
import { realpathSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

export interface StubReply {
  text?: string
  reasoning?: string
  tools?: Array<{ name: string; args: unknown; id?: string }>
  /** Default: "tool_calls" with tools, "stop" without. null = the server sends none */
  finish?: string | null
  /** An error chunk after everything above, on a stream that started fine */
  error?: { message: string; code?: string }
  /** Reported prompt tokens; null = no usage at all. Default 10 */
  promptTokens?: number | null
  /** Before the first byte */
  delayMs?: number
}

export interface StubServer {
  url: string
  /** Bodies of every POST, in order */
  requests: any[]
  stop(): Promise<void>
}

export function stubServer(reply: (body: any, index: number) => StubReply | Response | Promise<StubReply | Response>): StubServer {
  const requests: any[] = []
  const server = Bun.serve({ port: 0, idleTimeout: 60, async fetch(request) {
    if (request.method !== "POST") return new Response("{}", { status: 404 })
    const body = await request.json()
    requests.push(body)
    const answer = await reply(body, requests.length - 1)
    if (answer instanceof Response) return answer
    if (answer.delayMs) await Bun.sleep(answer.delayMs)
    const chunk = (choice: object, extra: object = {}) => ({ id: "stub", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: null, ...choice }], ...extra })
    const chunks: object[] = []
    if (answer.reasoning) chunks.push(chunk({ delta: { reasoning_content: answer.reasoning } }))
    if (answer.text) chunks.push(chunk({ delta: { content: answer.text } }))
    for (const [index, tool] of (answer.tools ?? []).entries()) {
      chunks.push(chunk({ delta: { tool_calls: [{ index, id: tool.id ?? `call_${requests.length}_${index}`, type: "function", function: { name: tool.name, arguments: typeof tool.args === "string" ? tool.args : JSON.stringify(tool.args) } }] } }))
    }
    const prompt = answer.promptTokens === undefined ? 10 : answer.promptTokens
    if (answer.error) chunks.push({ error: answer.error })
    else chunks.push(chunk(
      { finish_reason: answer.finish !== undefined ? answer.finish : answer.tools ? "tool_calls" : "stop" },
      prompt === null ? {} : { usage: { prompt_tokens: prompt, completion_tokens: 5, total_tokens: prompt + 5 } },
    ))
    return new Response(chunks.map(each => `data: ${JSON.stringify(each)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  } })
  // Not awaited: with a client still connected, Bun's stop() may never resolve
  return { url: server.url.href, requests, stop: async () => { void server.stop(true) } }
}

export interface Workspace {
  /** The project the CLI works in */
  root: string
  dir: string
  /** sessions.db of the runs in this workspace */
  database: string
  /** @param options.under a program to start it with, such as nohup */
  spawn(args: string[], options?: { stdin?: string; env?: Record<string, string>; keepOpen?: boolean; under?: string[] }): Bun.Subprocess<"pipe", "pipe", "pipe">
  /** The interactive CLI on a pseudo terminal (Bun.Terminal) */
  terminal(terminal: unknown, under?: string[]): Bun.Subprocess
  run(args: string[], options?: { stdin?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<{ exit: number; stdout: string; stderr: string }>
  remove(): void
}

/** @param config merged over a config with one keyless provider "stub" and its model "m", which isn't taken for a small one because it runs here */
export function workspace(server: { url: string }, config: Record<string, unknown> = {}, model: Record<string, unknown> = {}): Workspace {
  // The real path: on macOS the temp folder is a link
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-cli-"))), root = join(dir, "workspace"), settings = join(dir, "config", "alfa")
  mkdirSync(root)
  mkdirSync(settings, { recursive: true })
  writeFileSync(join(settings, "config.json"), JSON.stringify({
    check: false, language: { interface: "en" }, model: "stub/m",
    providers: { stub: { type: "openai-chat", baseURL: server.url, noKey: true, models: { m: { profile: "full", ...model } } } },
    folders: { [root]: { trust: "trusted", seenAt: "2026-01-01" } },
    ...config,
  }))
  const environment = (extra: Record<string, string> = {}): Record<string, string | undefined> => {
    const env: Record<string, string | undefined> = { ...process.env }
    for (const key of Object.keys(env)) if (key.startsWith("ALFA_") || key.startsWith("APCODE_")) delete env[key]
    // With it the colors are on, in a pipe too, and the tests compare what is written
    delete env["CI"]
    return Object.assign(env, { XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data"), ALFA_NO_UPDATE: "1", ...extra })
  }
  const command = [process.execPath, resolve(import.meta.dir, "../../src/cli/main.ts"), "-c", root, "--no-color"]
  const spawn: Workspace["spawn"] = (args, options = {}) => {
    const child = Bun.spawn([...(options.under ?? []), ...command, ...args], { env: environment(options.env), stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    if (options.stdin !== undefined) child.stdin.write(options.stdin)
    if (!options.keepOpen) child.stdin.end()
    return child
  }
  return {
    root, dir, spawn,
    terminal: (terminal, under = []) => Bun.spawn([...under, ...command], { env: environment({ TERM: "xterm-256color" }), terminal } as never),
    database: join(dir, "data", "alfa", "sessions.db"),
    async run(args, options = {}) {
      const child = spawn(args, options)
      const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 20_000)
      const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      clearTimeout(timer)
      return { exit, stdout, stderr }
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  }
}
