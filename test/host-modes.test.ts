/** The permission modes and rules as a host uses them */
import { expect, setDefaultTimeout, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { StubReply } from "./helpers/cli.ts"
import { allow, asks, blocks, deny, drive, hostOp, lastText, opened, scripted, type Wire } from "./helpers/driver.ts"

setDefaultTimeout(40_000)
const status = (line: Wire): boolean => line["type"] === "system" && line["subtype"] === "status" && line["permissionMode"] !== undefined

test("a plan: refused with a comment, then approved into the mode picked with it", async () => {
  const { server, bench } = scripted((_body, turn): StubReply => [
    { tools: [{ name: "write", args: { filePath: "a.txt", content: "too early" } }] },
    { tools: [{ name: "exit_plan", args: { plan: "# Plan\n1. write a.txt" } }] },
    { tools: [{ name: "exit_plan", args: { plan: "# Better plan\n1. write a.txt" } }] },
    { tools: [{ name: "write", args: { filePath: "a.txt", content: "now" } }] },
    { text: "Done." },
  ][turn] ?? { text: "?" })
  const d = drive(bench, ["--permission-mode", "plan"])
  await d.control({ subtype: "initialize" })
  expect(await opened(d)).toMatchObject({ permissionMode: "plan" })
  d.user("make a.txt")
  const first = await d.wait(asks)
  expect(first["request"]).toMatchObject({ tool_name: "ExitPlanMode", input: { plan: "# Plan\n1. write a.txt" }, permission_suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] })
  expect(existsSync(join(bench.root, "a.txt"))).toBe(false)
  d.send(deny(first, "Say how you check it"))
  const second = await d.wait(asks, { from: d.lines.indexOf(first) + 1 })
  expect(lastText(server.requests.at(-1))).toContain("Say how you check it")
  d.send(allow(second, { updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] }))
  expect(await d.result()).toMatchObject({ result: "Done.", is_error: false })
  expect(await Bun.file(join(bench.root, "a.txt")).text()).toBe("now")
  expect(d.lines.filter(asks)).toHaveLength(2)
  expect(d.lines.filter(status).map((line) => line["permissionMode"])).toEqual(["acceptEdits"])
  // Hosts read approved or not off the result
  expect(blocks(d.lines, "tool_result").map((one) => one["is_error"] === true)).toEqual([true, true, false, false])
  await d.end()
  const [row] = (await hostOp(bench, "list_sessions")).data
  const { data } = await hostOp(bench, "read_transcript", { path: row.path })
  expect(blocks(data.records, "tool_result").map((one) => one["is_error"] === true)).toEqual([true, true, false, false])
})

test("a plan approved as it is goes back to the mode before, and the host is told", async () => {
  const { bench } = scripted((_body, turn): StubReply => turn === 0 ? { tools: [{ name: "exit_plan", args: { plan: "# Plan" } }] } : { text: "ok" })
  const d = drive(bench)
  await d.control({ subtype: "initialize" })
  expect((await d.control({ subtype: "set_permission_mode", mode: "plan" }))["subtype"]).toBe("success")
  d.user("go")
  d.send(allow(await d.wait(asks)))
  await d.result()
  expect(d.lines.filter(status).map((line) => line["permissionMode"])).toEqual(["plan", "default"])
  await d.end()
})

test("the rules of a host hold even where nothing is asked, and a rule that can't be read is an error", async () => {
  const { bench } = scripted((_body, turn): StubReply => [
    { tools: [{ name: "bash", args: { command: "mkdir plain" } }] },
    { tools: [{ name: "bash", args: { command: "mkdir guarded" } }] },
    { tools: [{ name: "write", args: { filePath: "secret/x", content: "x" } }] },
  ][turn] ?? { text: "ok" })
  const d = drive(bench, ["--permission-mode", "bypassPermissions"])
  expect((await d.control({ subtype: "apply_flag_settings", settings: { permissions: { ask: ["Bash(mkdir guarded)"], deny: ["Edit(secret/**)"] } } }))["subtype"]).toBe("success")
  expect((await d.control({ subtype: "apply_flag_settings", settings: { permissions: { deny: ["Edit("] } } }))["subtype"]).toBe("error")
  d.user("go")
  const request = await d.wait(asks)
  expect(request["request"]).toMatchObject({ tool_name: "Bash", input: { command: "mkdir guarded" } })
  expect(existsSync(join(bench.root, "plain"))).toBe(true)
  d.send(deny(request, ""))
  await d.result()
  expect(existsSync(join(bench.root, "secret"))).toBe(false)
  await d.end()
})
