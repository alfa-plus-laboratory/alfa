/** A host program on the other end of the pipes: writes lines, collects lines */
import { afterAll } from "bun:test"
import { resolve } from "node:path"
import { stubServer, workspace, type StubReply, type StubServer, type Workspace } from "./cli.ts"

export type Wire = Record<string, any>

export interface DriverProcess {
  lines: Wire[]
  /** What stdout really had, for checks of the bytes */
  raw: string[]
  send(line: Wire): void
  /** A control request; resolves with its control_response */
  control(request: Wire): Promise<Wire>
  user(text: string | Wire[], uuid?: string): string
  /** The first line from `from` on that fits, now or later */
  wait(fits: (line: Wire) => boolean, options?: { from?: number; timeoutMs?: number }): Promise<Wire>
  result(nth?: number): Promise<Wire>
  /** Closes stdin and waits for the end */
  end(): Promise<{ exit: number; stderr: string }>
  kill(signal: NodeJS.Signals): void
  exited: Promise<number>
}

/** Title requests have a system prompt of their own and would shift every script by one */
export const isTitle = (body: any): boolean => !body.tools?.length
export const lastText = (body: any): string => JSON.stringify(body.messages.at(-1).content)
export const blocks = (lines: Wire[], type: string): Wire[] =>
  lines.flatMap((line) => Array.isArray(line["message"]?.content) ? line["message"].content.filter((one: Wire) => one["type"] === type) : [])
export const asks = (line: Wire): boolean => line["type"] === "control_request" && line["request"].subtype === "can_use_tool"

const answer = (request: Wire, response: Wire): Wire => ({ type: "control_response", response: { subtype: "success", request_id: request["request_id"], response } })
export const allow = (request: Wire, extra: Wire = {}): Wire => answer(request, { behavior: "allow", updatedInput: request["request"].input, ...extra })
export const deny = (request: Wire, message: string): Wire => answer(request, { behavior: "deny", message })
export const opened = (d: DriverProcess): Promise<Wire> => d.wait((line) => line["type"] === "system" && line["subtype"] === "init")

/**
 * A model that follows a script, and a workspace for one test file's runs of it. `turn`
 * counts the requests of conversations, subagents' included.
 */
export function scripted(script: (body: any, turn: number) => StubReply | Response, config: Record<string, unknown> = {}, model: Record<string, unknown> = {}): { server: StubServer; bench: Workspace } {
  let turn = 0
  const server = stubServer((body) => isTitle(body) ? { text: "A title" } : script(body, turn++))
  const bench = workspace(server, { permission: "default", permissionModes: 2, ...config }, model)
  afterAll(async () => {
    // Left over by a test that failed. Alive it would write its directory again
    await Promise.all([...children].map((child) => { child.kill("SIGKILL"); return child.exited }))
    bench.remove()
    await server.stop()
  })
  return { server, bench }
}

export const alfa = [process.execPath, resolve(import.meta.dir, "../../src/cli/main.ts")]

/** `alfa host <name>` with the files of a workspace */
export async function hostOp(bench: Workspace, name: string, args: unknown = {}): Promise<Wire> {
  const env: Record<string, string | undefined> = { ...process.env, XDG_CONFIG_HOME: resolve(bench.dir, "config"), XDG_DATA_HOME: resolve(bench.dir, "data") }
  for (const key of Object.keys(env)) if (key.startsWith("ALFA_")) delete env[key]
  const child = Bun.spawn([...alfa, "host", name], { env, stdin: new Blob([JSON.stringify(args)]), stdout: "pipe", stderr: "pipe" })
  return JSON.parse(await new Response(child.stdout).text()) as Wire
}

const children = new Set<Bun.Subprocess>()

export const STREAM = ["--input-format", "stream-json", "--output-format", "stream-json"]

export function drive(bench: Workspace, args: string[] = [], options: { env?: Record<string, string>; first?: string } = {}): DriverProcess {
  const child = bench.spawn([...STREAM, ...args], { keepOpen: true, ...(options.env ? { env: options.env } : {}) })
  children.add(child)
  void child.exited.then(() => children.delete(child))
  const lines: Wire[] = [], raw: string[] = []
  let waiters: Array<() => void> = [], over = false
  const stderr = new Response(child.stderr).text()
  const reading = (async () => {
    const decoder = new TextDecoder()
    let rest = ""
    for await (const chunk of child.stdout) {
      rest += decoder.decode(chunk, { stream: true })
      const parts = rest.split("\n")
      rest = parts.pop()!
      for (const part of parts) {
        raw.push(part)
        lines.push(JSON.parse(part) as Wire)
      }
      for (const wake of waiters.splice(0)) wake()
    }
    if (rest) throw new Error(`Half a line at the end of stdout: ${rest.slice(0, 200)}`)
    over = true
    for (const wake of waiters.splice(0)) wake()
  })()
  const write = (text: string) => {
    void child.stdin.write(text)
    void child.stdin.flush()
  }
  if (options.first !== undefined) write(`${options.first}\n`)
  const wait: DriverProcess["wait"] = async (fits, { from = 0, timeoutMs = 15_000 } = {}) => {
    const until = Date.now() + timeoutMs
    let at = from
    while (true) {
      for (; at < lines.length; at++) if (fits(lines[at]!)) return lines[at]!
      if (over || Date.now() > until) throw new Error(`${over ? "The process ended" : "Nothing came"}. stdout:\n${raw.slice(-30).map((line) => line.slice(0, 300)).join("\n")}\nstderr:\n${over ? await stderr : "(still open)"}`)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(1, until - Date.now()))
        waiters.push(() => { clearTimeout(timer); resolve() })
      })
    }
  }
  let requests = 0
  return {
    lines, raw, wait, exited: child.exited,
    send: (line) => write(`${JSON.stringify(line)}\n`),
    async control(request) {
      const id = `host-${++requests}`
      write(`${JSON.stringify({ type: "control_request", request_id: id, request })}\n`)
      return (await wait((line) => line["type"] === "control_response" && line["response"].request_id === id))["response"] as Wire
    },
    user(content, uuid = crypto.randomUUID()) {
      write(`${JSON.stringify({ type: "user", uuid, message: { role: "user", content } })}\n`)
      return uuid
    },
    async result(nth = 1) {
      let seen = 0
      return wait((line) => line["type"] === "result" && line["origin"] === undefined && ++seen === nth)
    },
    async end() {
      void child.stdin.end()
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000)
      const [exit, text] = await Promise.all([child.exited, stderr, reading])
      clearTimeout(timer)
      return { exit, stderr: text }
    },
    kill: (signal) => { child.kill(signal) },
  }
}
