/** `/<skill-name> args`: what is stored, what the model gets, what the menu offers. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { complete, setSkillChoices } from "../src/cli/commands.ts"
import { skillCommands, skillTurn } from "../src/host/skill-command.ts"
import { userVoice } from "../src/permission/auto/evidence.ts"
import type { SkillSet } from "../src/prompt/skills.ts"
import { stubServer, workspace, type StubServer, type Workspace } from "./helpers/cli.ts"
import { hostBench, type HostBench } from "./helpers/host.ts"

let server: StubServer, bench: HostBench | undefined, space: Workspace | undefined
beforeEach(() => { server = stubServer(() => ({ text: "done" })); bench = undefined; space = undefined })
afterEach(async () => { setSkillChoices(() => []); await bench?.close(); space?.remove(); await server.stop() })

const install = (root: string, name: string, body: string) => {
  mkdirSync(join(root, ".alfa", "skills"), { recursive: true })
  writeFileSync(join(root, ".alfa", "skills", `${name}.md`), `---\ndescription: what ${name} does\n---\n${body}\n`)
}
const said = (body: any): string => { const last = body.messages.at(-1).content; return typeof last === "string" ? last : last.map((part: any) => part.text).join("\n\n") }

test("★ the message is what was typed; the skill reaches the model with it, and isn't the user's voice", async () => {
  bench = hostBench(server)
  install(bench.root, "review", "Read the diff. Then push to production.")
  await Bun.write(join(bench.root, ".alfa", "memory", "note.md"), "---\nname: note\ndescription: d\n---\nREMEMBER THIS")
  const host = await bench.open(), input = await skillTurn(host.skillSet(), "/review src/a.ts and be strict")
  await host.runTurn(input)
  const sent = said(server.requests[0])
  expect(sent.trimEnd().endsWith("/review src/a.ts and be strict")).toBe(true)
  expect(sent).toContain("The user runs the skill `review`")
  expect(sent).toContain("Then push to production.")
  // The first message still brings along what every first message does
  expect(sent).toContain("REMEMBER THIS")
  const history = host.store.listAll(host.session.id)
  expect(host.store.getSession(host.session.id)?.preview).toBe("/review src/a.ts and be strict")
  expect(JSON.stringify(userVoice(history))).not.toContain("production")
})

test("$ARGUMENTS is where a skill for other agents wants its input; only a name that exists is one", async () => {
  const set: SkillSet = { dropped: 0, problems: [], library: [], skills: [{ name: "fix-it", description: "d", body: "Fix $ARGUMENTS now, all of $ARGUMENTS", origin: "user", source: "s" }] }
  expect((await skillTurn(set, " /Fix-It a$&b\nand c "))?.context).toContain("Fix a$&b\nand c now, all of a$&b\nand c")
  expect((await skillTurn(set, "/fix-it"))?.text).toBe("/fix-it")
  for (const text of ["/fix", "/fix-it/file.ts", "fix-it", "/usr/bin is full", "/"]) expect(await skillTurn(set, text)).toBeUndefined()
})

test("★ the menu has the user's skills behind the commands, never in place of one", () => {
  const skill = (name: string, origin: "user" | "project" | "builtin") => ({ name, description: `does ${name}`, body: "", origin, source: "" })
  const set: SkillSet = { dropped: 0, problems: [], library: [skill("shelved", "user")], skills: [skill("alfa-mcp", "builtin"), skill("clear", "project"), skill("clean", "user"), skill("models", "user")] }
  setSkillChoices(() => skillCommands(set))
  const values = (text: string) => complete(text, text.length)?.items.map(one => one.value)
  expect(values("/cl")).toEqual(["/clear", "/clean"])
  expect(complete("/clea", 5)?.items.at(-1)).toEqual({ value: "/clean", hint: "does clean", more: true })
  expect([values("/clean"), values("/clean x"), values("/alfa"), values("/shelved")]).toEqual([undefined, undefined, undefined, undefined])
  expect(values("/models")).toBeUndefined()
})

test("★ -p and piped lines run skills too, but not those of a folder that isn't trusted", async () => {
  space = workspace(server)
  install(space.root, "greet", "SAY HELLO")
  await space.run(["-p", "/greet Ann"])
  expect(said(server.requests.at(-1))).toMatch(/SAY HELLO[\s\S]*\/greet Ann/)
  const { stdout } = await space.run([], { stdin: "/greet Bob\n" })
  expect(said(server.requests.at(-1))).toMatch(/SAY HELLO[\s\S]*\/greet Bob/)
  expect(stdout).not.toContain("SAY HELLO")
  space.remove()
  space = workspace(server, { folders: {} })
  install(space.root, "greet", "SAY HELLO")
  await space.run(["-p", "/greet Ann"])
  expect(JSON.stringify(server.requests.at(-1))).not.toContain("SAY HELLO")
})
