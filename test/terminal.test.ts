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

const plan = (steps: number) => Array.from({ length: steps }, (_, at) => `${at + 1}. Change file${at + 1}.ts`).join("\n")
/** Sends a plan until it is approved */
const planner = (body: any): StubReply => JSON.stringify(body.messages).includes("approved the plan. Plan mode is off")
  ? { text: "Work done." } : { tools: [{ name: "exit_plan", args: { plan: plan(40) } }] }

test("★ a plan stays in the scrollback, and a no can say what should change", async () => {
  const run = await open(planner, { permission: "acceptEdits" })
  await run.line("/permission plan")
  await run.wait(/ plan · ctrl-c/)
  await run.line("make a plan")
  // The card stands below the plan while its lines are still coming
  const card = await run.wait(/40\. Change file40\.ts[\s\S]*Start with this plan\?/)
  for (const step of ["1. Change file1.ts", "20. Change file20.ts", "40. Change file40.ts"]) expect(card).toContain(step)
  expect(card).not.toContain("allow once")

  run.key("12 files are too many")
  await run.wait("❯ 3. 12 files are too many")
  run.key("\r")
  await run.wait("Start with this plan?")
  expect(run.text()).toContain("✎ 12 files are too many")
  expect(JSON.stringify(run.server.requests.at(-1).messages.at(-1))).toContain("did not approve the plan and says: 12 files are too many. Plan mode is still on.")

  // The second one, approved with ⏎
  run.key("\r")
  await run.wait("Work done.")
  expect(run.text()).toContain("✓ Start the work")
  // What the model is told is not for the reader
  expect(run.text()).not.toContain("The user approved the plan")
})

test("a plan turned down without a word waits for one, instead of letting the model guess", async () => {
  const run = await open(planner, { permission: "acceptEdits" })
  await run.line("/permission plan")
  await run.wait(/ plan · ctrl-c/)
  await run.line("make a plan")
  await run.wait("Start with this plan?")
  const asked = run.server.requests.length
  run.key("\x1b")
  await run.wait("⌁ interrupted")
  await Bun.sleep(300)
  expect(run.server.requests).toHaveLength(asked)
  expect(run.text()).not.toContain("Part of its work may be done")
})
