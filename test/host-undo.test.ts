/** Files put back, and skills by name, as a host asks for them */
import { expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { StubReply } from "./helpers/cli.ts"
import { drive, hostOp, lastText, scripted, type Wire } from "./helpers/driver.ts"

setDefaultTimeout(40_000)
const AUTO = { permission: "auto", classifier: { enabled: false } }

test("files go back to before a message, after a look at what that means", async () => {
  const { server, bench } = scripted((_body, turn): StubReply => [
    { tools: [{ name: "read", args: { filePath: "a.txt" } }] }, { tools: [{ name: "edit", args: { filePath: "a.txt", oldString: "one", newString: "two" } }] }, { text: "ok" },
    { tools: [{ name: "write", args: { filePath: "b.txt", content: "new" } }] }, { text: "ok" },
  ][turn] ?? { text: "I see." }, AUTO)
  writeFileSync(join(bench.root, "a.txt"), "one\n")
  const d = drive(bench)
  const first = d.user("change a")
  await d.result()
  const second = d.user("make b")
  await d.result(2)
  expect(readFileSync(join(bench.root, "a.txt"), "utf8")).toBe("two\n")
  expect((await d.control({ subtype: "rewind_files", user_message_id: second, dry_run: true }))["response"]).toEqual({ canRewind: true, filesChanged: [join(bench.root, "b.txt")], skipped: [] })
  expect(existsSync(join(bench.root, "b.txt"))).toBe(true)
  expect((await d.control({ subtype: "rewind_files", user_message_id: crypto.randomUUID() }))["subtype"]).toBe("error")
  const { response } = await d.control({ subtype: "rewind_files", user_message_id: first })
  expect(response.filesChanged.toSorted()).toEqual([join(bench.root, "a.txt"), join(bench.root, "b.txt")])
  expect(readFileSync(join(bench.root, "a.txt"), "utf8")).toBe("one\n")
  expect(existsSync(join(bench.root, "b.txt"))).toBe(false)
  // The model hears of it with the next message
  d.user("go on")
  await d.result(3)
  expect(JSON.stringify(server.requests.at(-1).messages)).toContain("put files back")
  await d.end()
  const [row] = (await hostOp(bench, "list_sessions")).data
  expect(existsSync(join(bench.dir, "data", "alfa", "checkpoints"))).toBe(true)
  await hostOp(bench, "delete_session", { session_id: row.session_id })
  expect(readdirSync(join(bench.dir, "data", "alfa", "checkpoints"), { recursive: true }).filter((one) => String(one).includes(row.session_id))).toEqual([])
})

test("a skill by its name: the message stays what was typed", async () => {
  const { server, bench } = scripted(() => ({ text: "ok" }), AUTO)
  const dir = join(bench.root, ".alfa", "skills", "tidy")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), "---\nname: tidy\ndescription: Tidies things up\n---\nPut every thing in its place.")
  const d = drive(bench)
  const { response } = await d.control({ subtype: "initialize" })
  expect(response.commands.map((one: Wire) => one["name"])).toEqual(["compact", "init", "context", "tidy"])
  const id = d.user("/tidy the desk")
  await d.result()
  expect(d.lines.find((line) => line["uuid"] === id)!["message"].content).toEqual([{ type: "text", text: "/tidy the desk" }])
  expect(lastText(server.requests.at(-1))).toContain("Put every thing in its place.")
  await d.end()
  const [row] = (await hostOp(bench, "list_sessions")).data
  expect(row).toMatchObject({ last_prompt: "/tidy the desk" })
  const { data } = await hostOp(bench, "read_transcript", { path: row.path })
  expect(JSON.stringify(data.records.find((line: Wire) => line["type"] === "user")["message"])).not.toContain("in its place")
})
