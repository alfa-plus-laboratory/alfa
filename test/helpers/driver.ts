/** A host program on the other end of the pipes: writes lines, collects lines */
import type { Workspace } from "./cli.ts"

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

export const STREAM = ["--input-format", "stream-json", "--output-format", "stream-json"]

export function drive(bench: Workspace, args: string[] = [], options: { env?: Record<string, string>; first?: string } = {}): DriverProcess {
  const child = bench.spawn([...STREAM, ...args], { keepOpen: true, ...(options.env ? { env: options.env } : {}) })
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
