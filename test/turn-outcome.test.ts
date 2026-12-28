/**
 * How a turn that didn't finish ends: the exit code, no silent repeat, and nothing left
 * running. Each of these used to look like success from the outside.
 */
import { afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { MAX_STEPS } from "../src/prompt/max-steps.ts"
import { Store } from "../src/session/store.ts"
import { stubServer, workspace, type StubServer, type Workspace } from "./helpers/cli.ts"

let server: StubServer, space: Workspace
afterEach(async () => { await server.stop(); space.remove() })
const setup = (reply: Parameters<typeof stubServer>[0]) => { server = stubServer(reply); space = workspace(server, { classifier: { enabled: false } }) }
const main = (body: any): boolean => (body.tools?.length ?? 0) > 0

test("a request the server refuses is exit code 1, not a finished run", async () => {
  setup(() => Response.json({ error: { message: "no such key" } }, { status: 401 }))
  const run = await space.run(["-p", "hello"])
  expect(run.exit).toBe(1)
  expect(run.stdout + run.stderr).toContain("no such key")
})

test("★ an error chunk behind a tool call: the tool doesn't run, and the turn isn't sent again", async () => {
  setup(() => ({ tools: [{ name: "write", args: { filePath: "made.txt", content: "x" } }], error: { message: "upstream went away" } }))
  const run = await space.run(["-p", "write a file", "--permission", "default"])
  expect(run.exit).toBe(1)
  // the unanswered tool result made the drain start the same turn again, with no delay
  expect(server.requests.filter(main)).toHaveLength(1)
  expect(existsSync(join(space.root, "made.txt"))).toBe(false)
  const store = new Store(space.database)
  const tool = store.listAll(store.latestSession(space.root)!.id).flatMap(message => message.parts).find(part => part.type === "tool")!
  store.close()
  expect(JSON.stringify(tool)).toContain("did not run")
}, 20_000)

test("★ the step limit ends the run: no second set of steps, and not exit code 0", async () => {
  // Another file each time: the same call over and over ends much sooner, for another reason
  let next = 0
  setup(() => ({ tools: [{ name: "read", args: { filePath: `missing${next++}.txt` } }] }))
  const run = await space.run(["-p", "look for ever"], { timeoutMs: 55_000 })
  expect(server.requests).toHaveLength(MAX_STEPS)
  expect(run.exit).toBe(1)
}, 60_000)

const CALL = '<tool_call>\n{"name": "read", "arguments": {"filePath": "a.txt"}}\n</tool_call>'
test.each<[string, Parameters<typeof stubServer>[0], number, string]>([
  ["no answer at all", () => ({}), 3, "the model gave no answer"],
  ["a call among other words", () => ({ text: `I will read it.\n${CALL}\nThen I will see.` }), 3, "--jinja"],
  ["the same call for ever", () => ({ tools: [{ name: "read", args: { filePath: "missing.txt" } }] }), 5, "the same calls"],
  ["a window that holds nothing", () => Response.json({ error: { message: "This model's maximum context length is 4096 tokens. However, you requested 9000 tokens.", code: "context_length_exceeded" } }, { status: 400 }), 1, "Start the server with a larger context"],
])("★ %s: a few requests, a reason, and exit code 1", async (_, reply, requests, reason) => {
  setup(reply)
  const run = await space.run(["-p", "read a.txt"], { timeoutMs: 25_000 })
  expect(run.exit).toBe(1)
  expect(run.stderr + run.stdout).toContain(reason)
  expect(server.requests.filter(main)).toHaveLength(requests)
}, 30_000)

test("★ a call written as text, and nothing else, runs like any other", async () => {
  setup((body) => body.messages.some((message: any) => message.role === "tool") ? { text: "It says: hello" } : { text: CALL })
  writeFileSync(join(space.root, "a.txt"), "hello\n")
  const run = await space.run(["-p", "read a.txt"])
  expect({ exit: run.exit, stdout: run.stdout.includes("It says: hello") }).toEqual({ exit: 0, stdout: true })
  expect(JSON.stringify(server.requests[1].messages.at(-1))).toContain("hello")
}, 20_000)

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
const gone = async (pid: number): Promise<boolean> => { for (let i = 0; i < 120 && alive(pid); i++) await Bun.sleep(25); return !alive(pid) }
/** A model that starts a job and then says nothing for a while. Waits until both are so and returns the job's pid */
const withJob = (): (() => Promise<number>) => {
  let held = false
  setup(body => {
    if (body.messages.some((message: any) => message.role === "tool")) { held = true; return { delayMs: 15_000, text: "done" } }
    return { tools: [{ name: "bash", args: { command: "echo $$ > pid; exec sleep 300", description: "wait", background: true } }] }
  })
  const file = join(space.root, "pid")
  return async () => {
    for (let i = 0; i < 400 && !(held && existsSync(file)); i++) await Bun.sleep(25)
    const pid = Number(readFileSync(file, "utf8"))
    expect(alive(pid)).toBe(true)
    return pid
  }
}

test.each([["-p", "SIGTERM", 143], ["-p", "SIGINT", 130], ["-p", "SIGHUP", 129], ["piped", "SIGTERM", 143], ["piped", "SIGINT", 130], ["piped", "SIGHUP", 129]] as const)("★ %s: %s takes the background jobs down with it", async (mode, signal, code) => {
  const started = withJob()
  const child = mode === "-p" ? space.spawn(["-p", "start it"]) : space.spawn([], { stdin: "start it\n" })
  const pid = await started()
  child.kill(signal)
  expect(await child.exited).toBe(code)
  expect(await gone(pid)).toBe(true)
}, 20_000)

// setsid makes it the controlling terminal, as a window has it. Without one no signal comes
test.skipIf(process.platform !== "linux" || !Bun.which("setsid"))("★ closing the terminal window takes them down as well", async () => {
  const started = withJob()
  let screen = ""
  const terminal = new (Bun as any).Terminal({ cols: 100, rows: 30, data: (_: unknown, bytes: Uint8Array) => { screen += new TextDecoder().decode(bytes) } })
  const child = space.terminal(terminal, ["setsid", "--ctty", "--wait"])
  // Typed before the input box is there, the line is lost
  for (let i = 0; i < 250 && !screen.includes("stub/m"); i++) await Bun.sleep(40)
  await Bun.sleep(300)
  terminal.write("start it")
  await Bun.sleep(100)
  terminal.write("\r")
  const pid = await started()
  terminal.close()
  await child.exited
  expect(await gone(pid)).toBe(true)
}, 30_000)

// A handler would undo it: nohup works by ignoring the signal
test.skipIf(process.platform === "win32")("a run under nohup stays when the terminal goes", async () => {
  const started = withJob()
  const child = space.spawn(["-p", "start it"], { under: ["nohup"] })
  const pid = await started()
  child.kill("SIGHUP")
  await Bun.sleep(500)
  expect([child.exitCode, alive(pid)]).toEqual([null, true])
  child.kill("SIGTERM")
  expect(await child.exited).toBe(143)
  expect(await gone(pid)).toBe(true)
}, 20_000)
