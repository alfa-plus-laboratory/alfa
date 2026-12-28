/** The interactive program on a real pseudo terminal: what is on the screen, and when */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { stripAnsi } from "../src/cli/width.ts"
import { stubServer, workspace, type StubReply } from "./helpers/cli.ts"
import { isTitle } from "./helpers/driver.ts"

setDefaultTimeout(40_000)

let clean: Array<() => unknown> = []
afterEach(async () => { for (const each of clean.reverse()) await each(); clean = [] })

/** @param script the model's replies; title requests are not counted */
async function open(script: (body: any, turn: number) => StubReply, config: Record<string, unknown> = {}) {
  let turn = 0, shown = "", from = 0
  const server = stubServer((body) => isTitle(body) ? { text: "A title" } : script(body, turn++))
  const space = workspace(server, { permission: "auto", classifier: { enabled: false }, ...config })
  const terminal = new (Bun as any).Terminal({ cols: 120, rows: 40, data: (_: unknown, bytes: Uint8Array) => { shown += new TextDecoder().decode(bytes) } })
  const child = space.terminal(terminal)
  clean.push(() => server.stop(), () => space.remove(), async () => { child.kill(); await child.exited; terminal.close() })
  const run = {
    space, server,
    /** Everything drawn since the last key, frames included */
    text: () => stripAnsi(shown.slice(from)),
    async wait(what: string | RegExp): Promise<string> {
      for (let i = 0; i < 400; i++) {
        if (typeof what === "string" ? run.text().includes(what) : what.test(run.text())) return run.text()
        await Bun.sleep(25)
      }
      throw new Error(`${what} never came. Last on the screen:\n${run.text().slice(-3_000)}`)
    },
    key(keys: string): void {
      from = shown.length
      terminal.write(keys)
    },
    async line(text: string): Promise<void> {
      terminal.write(text)
      await run.wait(text.slice(-20))
      run.key("\r")
    },
  }
  await run.wait("ctrl-c ×2")
  return run
}

test("★ the footer shows a setting as soon as its command is done, without another key", async () => {
  const run = await open(() => ({ text: "ok" }))
  await run.line("/effort high")
  await run.wait(/ · effort high · /)
  await run.line("/think off")
  await run.wait(/ · thinking off · /)
})
