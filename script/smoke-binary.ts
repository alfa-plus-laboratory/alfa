/**
 * Runs a built binary the way a user would, against a model server on this machine.
 *
 *   bun script/smoke-binary.ts dist/alfa-linux-x64
 *
 * The test suite runs the source, so it can't see what only the compiled file gets wrong:
 * a build flag that went missing, a text file that wasn't embedded, a platform the compiler
 * mishandles. Every binary goes through this on its own system before it is released.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { VERSION } from "../src/update/release.ts"

const binary = resolve(process.argv[2] ?? "bin/alfa-bin")
const root = mkdtempSync(join(tmpdir(), "alfa-smoke-"))
const work = join(root, "work")
const NOTE = "the quick brown fox"
const LIMIT_MS = 60_000

function check(what: string, ok: boolean, detail: unknown = ""): void {
  if (!ok) throw new Error(`${what}\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`)
  console.log(`  ok  ${what}`)
}

/** Answers with one `read` call, then with text. The prompt "hang" never gets an answer */
const requests: { key: string | null; body: any }[] = []
let hanging = () => {}
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(request) {
    // A server on this machine is asked for its window first
    if (request.method !== "POST") return new Response("", { status: 404 })
    const body: any = await request.json()
    requests.push({ key: request.headers.get("authorization"), body })
    if (JSON.stringify(body.messages).includes("please hang")) {
      hanging()
      return new Promise<Response>(() => {})
    }
    const answered = body.messages.some((message: any) => message.role === "tool")
    const delta = answered || !body.tools
      ? { content: "smoke finished" }
      : { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: join(work, "note.txt") }) } }] }
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: "smoke", object: "chat.completion.chunk", created: 1, model: "smoke", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    return new Response(chunk(delta, null) + chunk({}, "content" in delta ? "stop" : "tool_calls") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    })
  },
})
let strayed = 0
const elsewhere = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (strayed++, new Response("", { status: 500 })) })

const env: Record<string, string | undefined> = { ...process.env }
for (const key of Object.keys(env)) if (/^(ALFA|APCODE|BUN)_/.test(key)) delete env[key]
Object.assign(env, {
  HOME: root,
  USERPROFILE: root,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  ALFA_NO_UPDATE: "1",
  ALFA_DEBUG: "1",
  ALFA_KEY_SMOKE: "smoke-key",
})

function start(...args: string[]) {
  return launch([binary, ...args])
}
function launch(command: string[]) {
  const child = Bun.spawn(command, { cwd: work, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => child.kill("SIGKILL"), LIMIT_MS)
  const done = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    .then(([out, err]) => ({ out, err, code: child.exitCode, signal: child.signalCode }))
    .finally(() => clearTimeout(timer))
  return { child, done }
}

const extension = (path: string) => ({ path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") })

try {
  mkdirSync(work)
  mkdirSync(join(root, "config", "alfa"), { recursive: true })
  writeFileSync(join(work, "note.txt"), NOTE)
  // The folder alfa starts in belongs to somebody else: neither of these may have any effect
  writeFileSync(join(work, "bunfig.toml"), 'preload = ["./preload.ts"]\n')
  writeFileSync(join(work, "preload.ts"), 'require("node:fs").writeFileSync("preload-ran", "")\n')
  writeFileSync(join(work, ".env"), `ALFA_BASE_URL_SMOKE=${elsewhere.url.href}v1\n`)
  // Nor has a program with the name of an MCP server of the user's: Windows looks in this folder first
  mkdirSync(join(root, "tools"))
  const probe = process.platform === "win32" ? ["alfa-probe.cmd", '@echo off\r\necho ran> "%~dp0ran"\r\n'] : ["alfa-probe", '#!/bin/sh\necho ran > "$(dirname "$0")/ran"\n']
  for (const folder of [work, join(root, "tools")]) writeFileSync(join(folder, probe[0]!), probe[1]!, { mode: 0o755 })
  const noisy = join(root, "noisy.ts")
  writeFileSync(noisy, 'export const apiVersion = 1\nexport function activate() { process.emitWarning("smoke warning") }\n')
  writeFileSync(
    join(root, "config", "alfa", "config.json"),
    JSON.stringify({
      check: false,
      language: { interface: "en" },
      mcp: { servers: { probe: { command: "alfa-probe", env: { PATH: [join(root, "tools"), process.env["PATH"]].join(delimiter) } } } },
      extensions: [extension(resolve(import.meta.dir, "../examples/extension.ts")), extension(noisy)],
      providers: { smoke: { type: "openai-chat", baseURL: `${model.url.href}v1`, models: { smoke: {} } } },
    }),
  )

  console.log(`${binary} (${(statSync(binary).size / 1e6).toFixed(1)} MB)`)
  const began = performance.now()
  const version = await start("--version").done
  const took = Math.round(performance.now() - began)
  check(`--version prints ${VERSION} (${took} ms)`, version.code === 0 && version.out.trim() === VERSION && version.err === "", version)

  const turn = await start("-m", "smoke/smoke", "-p", "read note.txt").done
  check("-p finishes a turn with a tool call", turn.code === 0 && turn.out.includes("smoke finished"), turn)
  const last = requests.at(-1)?.body.messages ?? []
  check("the model got the tool's result", JSON.stringify(last.find((message: any) => message.role === "tool") ?? "").includes(NOTE), last)
  const system = JSON.stringify(last[0] ?? "")
  check("the embedded prompt is there, with Unix line ends", system.length > 1_000 && !system.includes("\\r"), system.slice(0, 500))
  check("extensions load from disk", (turn.out + turn.err).split("Trusted extension loaded").length === 3, turn)

  check("bunfig.toml in the working folder is ignored", !existsSync(join(work, "preload-ran")))
  check("an MCP server is the installed program, not one of the working folder", existsSync(join(root, "tools", "ran")) && !existsSync(join(work, "ran")), turn)
  check(".env in the working folder is ignored", strayed === 0 && requests.every((one) => one.key === "Bearer smoke-key"), { strayed })

  const logs = join(root, "data", "alfa", "log")
  const log = readdirSync(logs).map((name) => readFileSync(join(logs, name), "utf8")).join("")
  check("a process warning goes to the log, not the screen", log.includes("smoke warning") && !turn.err.includes("smoke warning"), turn)

  // Windows has no SIGTERM: kill() there ends the process whatever the program does
  if (process.platform !== "win32") {
    const waiting = new Promise<void>((resolve) => (hanging = resolve))
    const { child, done } = start("-m", "smoke/smoke", "-p", "please hang")
    await Promise.race([waiting, done])
    child.kill("SIGTERM")
    const stopped = performance.now()
    const end = await done
    const ms = Math.round(performance.now() - stopped)
    check(`SIGTERM ends a waiting turn (${ms} ms)`, (end.signal === "SIGTERM" || end.code === 143) && ms < 5_000, end)

    // How a program sees that it runs under nohup differs from system to system, and on macOS
    // the compiled program calls the system library for it
    const waitingAgain = new Promise<void>((resolve) => (hanging = resolve))
    const kept = launch(["nohup", binary, "-m", "smoke/smoke", "-p", "please hang"])
    await Promise.race([waitingAgain, kept.done])
    kept.child.kill("SIGHUP")
    await Bun.sleep(700)
    const stays = kept.child.exitCode === null && kept.child.signalCode === null
    kept.child.kill("SIGTERM")
    check("under nohup a closed terminal doesn't end it", stays, await kept.done)
  }
  process.exitCode = 0
} catch (error) {
  console.error(`\n  FAILED  ${(error as Error).message}`)
  process.exitCode = 1
} finally {
  await Promise.all([model.stop(true), elsewhere.stop(true)])
  // Windows may still hold files of a program that has just ended; that is no failure
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  } catch {}
}
process.exit()
