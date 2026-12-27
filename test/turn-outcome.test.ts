/**
 * How a turn that didn't finish ends: the exit code, no silent repeat, and nothing left
 * running. Each of these used to look like success from the outside.
 */
import { afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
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

test.each([["-p", "SIGTERM", 143], ["-p", "SIGINT", 130], ["piped", "SIGTERM", 143], ["piped", "SIGINT", 130]] as const)("★ %s: %s takes the background jobs down with it", async (mode, signal, code) => {
  let held = false
  setup(body => {
    if (body.messages.some((message: any) => message.role === "tool")) { held = true; return { delayMs: 15_000, text: "done" } }
    return { tools: [{ name: "bash", args: { command: "echo $$ > pid; exec sleep 300", description: "wait", background: true } }] }
  })
  const child = mode === "-p" ? space.spawn(["-p", "start it"]) : space.spawn([], { stdin: "start it\n" })
  const pidFile = join(space.root, "pid")
  for (let i = 0; i < 400 && !(held && existsSync(pidFile)); i++) await Bun.sleep(25)
  const pid = Number(readFileSync(pidFile, "utf8"))
  expect(() => process.kill(pid, 0)).not.toThrow()
  child.kill(signal)
  expect(await child.exited).toBe(code)
  for (let i = 0; i < 40; i++) { try { process.kill(pid, 0) } catch { break } await Bun.sleep(25) }
  expect(() => process.kill(pid, 0)).toThrow()
}, 20_000)
