/** Which files count as secret, where the answer depends on more than the file's own name. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { isSecretPath } from "../src/permission/auto/secrets.ts"
import { PermissionGate } from "../src/permission/gate.ts"
import { discoverInstructions } from "../src/prompt/instructions.ts"
import { discoverMemories, MEMORY_DIR } from "../src/prompt/memory.ts"
import { discoverSkills, SKILLS_DIR } from "../src/prompt/skills.ts"

const HOME = realpathSync(mkdtempSync(join(tmpdir(), "alfa-secret-paths-")))
const PROJECT = join(HOME, "secret-santa")
const write = (path: string, text = "x"): void => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }

beforeAll(() => {
  for (const file of ["AGENTS.md", "names.json", ".env", "secrets.json"]) write(join(PROJECT, file))
  symlinkSync(PROJECT, join(HOME, "linked"))
})
afterAll(() => rmSync(HOME, { recursive: true, force: true }))

test("★ a project whose folder is called secret-something has ordinary files", async () => {
  const asked: string[] = []
  for (const root of [PROJECT, join(HOME, "linked")]) {
    const gate = new PermissionGate(async (request) => { asked.push(request.patterns[0]!); return "reject" }, { root })
    const secret = (file: string) => isSecretPath(file, root)
    expect(["AGENTS.md", "names.json", ".env", "secrets.json"].map(secret)).toEqual([false, false, true, true])
    await gate.ask({ permission: "read", patterns: ["names.json"] })
    await gate.ask({ permission: "bash", patterns: ["grep -r santa names.json"], metadata: { command: "grep -r santa names.json" } })
  }
  expect(asked).toEqual([])
  expect(discoverInstructions({ cwd: PROJECT, root: PROJECT, home: HOME, configDirectory: join(HOME, "none") }).map((one) => one.content)).toEqual(["x"])
})

test("the folder's name still counts where it says what is kept there, and from outside", () => {
  expect(isSecretPath("db.json", join(HOME, "secrets"))).toBe(true)
  expect(isSecretPath(join(PROJECT, "names.json"), join(HOME, "other"))).toBe(true)
  expect(isSecretPath("config", join(HOME, ".ssh"))).toBe(true)
})

test("★ a skill or a note about secrets is loaded, a link to a secret is not", () => {
  const root = join(HOME, "app")
  write(join(root, ".env"), "KEY=1")
  write(join(root, SKILLS_DIR, "secret-scan", "SKILL.md"), "---\ndescription: finds keys\n---\nbody")
  write(join(root, MEMORY_DIR, "credentials.md"), "they are in the vault")
  symlinkSync(join(root, ".env"), join(root, MEMORY_DIR, "linked.md"))
  symlinkSync(join(root, ".env"), join(root, "AGENTS.md"))
  expect(discoverSkills({ root, program: "alfa" })).toMatchObject({ skills: [{ name: "secret-scan" }], problems: [] })
  expect(discoverMemories(root)).toMatchObject({ memos: [{ content: "they are in the vault" }], dropped: 1 })
  expect(discoverInstructions({ cwd: root, root, home: HOME, configDirectory: join(HOME, "none") })).toMatchObject([{ content: "", linked: true }])
})
