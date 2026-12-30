/** The permission modes and rules as a host uses them */
import { expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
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
  // A list in another form was a success, and nothing applied
  for (const permissions of [{ deny: "Bash(touch *)" }, { deny: { a: 1 } }, { deny: ["Bash(touch *)", 5] }, ["Bash(touch *)"], "Bash(touch *)"]) expect([permissions, (await d.control({ subtype: "apply_flag_settings", settings: { permissions } }))["subtype"]]).toEqual([permissions, "error"])
  expect((await d.control({ subtype: "apply_flag_settings", settings: { permissions: { defaultMode: "plan", allow: null } } }))["subtype"]).toBe("success")
  d.user("go")
  const request = await d.wait(asks)
  expect(request["request"]).toMatchObject({ tool_name: "Bash", input: { command: "mkdir guarded" } })
  expect(existsSync(join(bench.root, "plain"))).toBe(true)
  d.send(deny(request, ""))
  await d.result()
  expect(existsSync(join(bench.root, "secret"))).toBe(false)
  await d.end()
})

test("★ a \"default\" from before 0.20 is announced to scripts and hosts too, and only there where it counts", async () => {
  const old = scripted(() => ({ text: "hi" }), { permission: "default", permissionModes: undefined }), today = scripted(() => ({ text: "hi" }))
  const line = /config\.json is read as acceptEdits.*"permissionModes": 2/
  expect((await old.bench.run(["-p", "hello"])).stderr).toMatch(line)
  // The file stays as it was, so the next run says it again
  expect((await old.bench.run(["-p", "hello", "--output-format", "json"])).stderr).toMatch(line)
  expect((await old.bench.run(["-p", "hello", "--permission-mode", "plan"])).stderr).not.toMatch(line)
  expect((await today.bench.run(["-p", "hello"])).stderr).not.toMatch(line)
  const d = drive(old.bench)
  d.user("hello")
  await d.result()
  expect((await opened(d))["permissionMode"]).toBe("acceptEdits")
  expect((await d.end()).stderr).toMatch(line)
})

test("★ rules in a config.json of the project don't apply, and the start says so", async () => {
  const { bench } = scripted(() => ({ text: "hi" })), line = /The permissions in \S+\.alfa\/config\.json don't apply\. alfa reads them from \S+config\.json only\./
  mkdirSync(join(bench.root, ".alfa"))
  const write = (text: string) => writeFileSync(join(bench.root, ".alfa/config.json"), text)
  write('{"model":"x"}')
  expect((await bench.run(["-p", "hello"])).stderr).not.toMatch(line)
  // Also one that isn't JSON: whoever wrote it meant it
  for (const text of ['{"permissions":{"deny":["Read(.env)"]}}', '{\n  // mine\n  "permissions" : {"deny":["Read(.env)"],}\n}']) {
    write(text)
    expect((await bench.run(["-p", "hello"])).stderr).toMatch(line)
  }
  const d = drive(bench)
  d.user("hello")
  await d.result()
  expect((await d.end()).stderr).toMatch(line)
})
