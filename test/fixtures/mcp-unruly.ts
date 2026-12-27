/**
 * An MCP server on stdio that misbehaves on request. Every start appends a line to the file
 * in argv[2], every message received goes there too; argv[3] is what goes wrong from the start.
 *
 * Tools: echo; starts (how often it was started); die (exits during the call); leave (answers,
 * then exits); freeze (never answers anything again); slow (progress every 40 ms for `ms`)
 */
import { appendFileSync, closeSync, readFileSync } from "node:fs"

const [log = "", mode = ""] = process.argv.slice(2)
const note = (line: string): void => appendFileSync(log, line + "\n")
const send = (message: object): void => { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n") }
const text = (id: unknown, value: string): void => send({ id, result: { content: [{ type: "text", text: value }] } })
const starts = (): number => readFileSync(log, "utf8").split("\n").filter(line => line === "START").length

note("START")
if (mode === "refuse" || (mode === "once" && starts() > 1)) {
  process.stderr.write("warming up\nboom: no database\n")
  process.exit(3)
}
if (mode === "garbage") {
  process.stdout.write("Listening on port 1234\nnull\n42\n[]\n{\"no\":\"message\"}\n")
}
if (mode === "endless") {
  process.stdout.write("x".repeat(33 * 1024 * 1024))
}

let frozen = false
let rest = ""
process.stdin.on("data", (chunk: Buffer) => {
  const lines = (rest + chunk.toString()).split("\n")
  rest = lines.pop()!
  for (const line of lines) if (line.trim()) { note(line); void handle(JSON.parse(line)) }
})

async function handle({ id, method, params }: { id?: unknown; method?: string; params?: any }): Promise<void> {
  if (frozen || mode === "garbage") return
  if (method === "initialize") {
    // In two pieces, one of them with half a message behind it
    const answer = JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "unruly", version: "1" } } })
    process.stdout.write(answer.slice(0, 20))
    await Bun.sleep(10)
    return void process.stdout.write(answer.slice(20) + "\n")
  }
  if (method === "notifications/initialized") return mode === "ping" ? send({ id: "health", method: "ping" }) : undefined
  if (method === "ping") return send({ id, result: {} })
  if (method === "tools/list") {
    send({ id, result: { tools: ["echo", "starts", "die", "leave", "freeze", "slow"].map(name => ({ name, inputSchema: { type: "object", properties: {} } })) } })
    if (mode === "deaf") closeSync(0)
    return
  }
  if (method !== "tools/call") return
  switch (params.name) {
    case "starts": return text(id, String(starts()))
    case "die": process.exit(3)
    case "leave": text(id, "bye"); return void setTimeout(() => process.exit(0), 20)
    case "freeze": frozen = true; return
    case "slow": {
      const until = Date.now() + params.arguments.ms
      for (let step = 1; Date.now() < until; step++) {
        await Bun.sleep(40)
        send({ method: "notifications/progress", params: { progressToken: params._meta?.progressToken, progress: step, total: 10, message: "indexing" } })
      }
      return text(id, "slow but sure")
    }
    default: return text(id, String(params.arguments?.text ?? ""))
  }
}
