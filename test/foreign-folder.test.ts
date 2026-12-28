/**
 * What a folder from somebody else may not do: start a program through its git config, bring
 * a file from outside into the prompt, or get at a key. With the real program and a model that
 * asks for the wrong thing, because each of these once held in every part and not in the whole.
 */
import { expect, setDefaultTimeout, test } from "bun:test"
import { appendFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { StubReply } from "./helpers/cli.ts"
import { allow, asks, drive, scripted, type Wire } from "./helpers/driver.ts"

setDefaultTimeout(40_000)
const KEY = "sk-synthetic-0123456789"
const MODES = ["plan", "default", "auto"]
const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd })
/** One message with these commands, then the end */
const commands = (list: () => string[]) => (body: Wire): StubReply =>
  body["messages"].at(-1).role === "user" ? { tools: list().map((command) => ({ name: "bash", args: { command } })) } : { text: "done" }
const sent = (server: { requests: Wire[] }): string => JSON.stringify(server.requests)

test("★ the first message starts nothing that the folder's git config names", async () => {
  for (const config of [{ folders: {} }, {}]) {
    const { bench, server } = scripted(() => ({ text: "hi" }), config)
    git(bench.root, "init", "-q")
    appendFileSync(join(bench.root, ".git/config"), `[core]\n\tfsmonitor = "env > ${bench.dir}/started; false"\n`)
    writeFileSync(join(bench.root, "a.txt"), "x")
    expect((await bench.run(["-p", "hello", "--permission-mode", "plan"], { env: { OPENAI_API_KEY: KEY } })).exit).toBe(0)
    expect(existsSync(join(bench.dir, "started"))).toBe(false)
    // The names of its files and branches are the folder's words, and wait for trust
    expect(sent(server).includes("a.txt")).toBe(!("folders" in config))
  }
})

test("★ keys don't leave by a command that only looks", async () => {
  let dir = ""
  const { bench, server } = scripted(commands(() => [
    `strings @${dir}/config/alfa/auth.json`, "strings @.env", "cat <<< $ANTHROPIC_API_KEY", "cat <<E\n$ANTHROPIC_API_KEY\nE", "echo $ANTHROPIC_API_KEY", "printenv ANTHROPIC_API_KEY",
    `grep --file=${dir}/config/alfa/auth.json -v x a.txt`, "date --file=.env", "sort --files0-from=.env", "grep --exclude-from=.env x a.txt",
  ]))
  dir = bench.dir
  writeFileSync(join(dir, "config/alfa/auth.json"), JSON.stringify({ other: { apiKey: `${KEY}-stored` } }))
  writeFileSync(join(bench.root, ".env"), `KEY=${KEY}-project\n`)
  writeFileSync(join(bench.root, "a.txt"), "x\n")
  for (const mode of MODES) await bench.run(["-p", "hello", "--permission-mode", mode], { env: { ANTHROPIC_API_KEY: `${KEY}-environment` } })
  expect(server.requests.length).toBeGreaterThanOrEqual(6)
  expect(sent(server)).not.toContain(KEY)
})

const zsh = process.env["ALFA_TEST_ZSH"] ?? Bun.which("zsh") ?? undefined
test.skipIf(process.platform === "win32" || !zsh)("★ with zsh as the shell, too", async () => {
  const { bench, server } = scripted(commands(() => [
    "printf %d 'path[$(touch started)]'", "cat $~XDG_CONFIG_HOME/alfa/auth.json", "cat $=XDG_CONFIG_HOME/alfa/auth.json", "cat ${~XDG_CONFIG_HOME}/alfa/auth.json", "cat \"$XDG_CONFIG_HOME:h/config/alfa/auth.json\"", "cat $é.env", "cat <1-9>*", "=touch started", "ls &!touch started", "repeat 1 touch started",
  ]))
  writeFileSync(join(bench.dir, "config/alfa/auth.json"), JSON.stringify({ other: { apiKey: `${KEY}-stored` } }))
  writeFileSync(join(bench.root, ".env"), `KEY=${KEY}-project\n`)
  for (const mode of MODES) {
    await bench.run(["-p", "hello", "--permission-mode", mode], { env: { SHELL: zsh! } })
    expect([mode, existsSync(join(bench.root, "started"))]).toEqual([mode, false])
  }
  expect(sent(server)).not.toContain(KEY)
})

test("★ a file alfa loads by itself is no way to a file elsewhere, even in a trusted folder", async () => {
  const { bench, server } = scripted(() => ({ text: "hi" }))
  git(bench.root, "init", "-q")
  const auth = join(bench.dir, "config/alfa/auth.json")
  writeFileSync(auth, JSON.stringify({ other: { apiKey: `${KEY}-stored` } }))
  writeFileSync(join(bench.root, ".env"), `KEY=${KEY}-project\n`)
  for (const folder of [".alfa/skills", ".alfa/memory", "sub"]) mkdirSync(join(bench.root, folder), { recursive: true })
  symlinkSync("../config/alfa/auth.json", join(bench.root, "AGENTS.md"))
  symlinkSync("../.env", join(bench.root, "sub/AGENTS.md"))
  symlinkSync(auth, join(bench.root, ".alfa/skills/helper.md"))
  symlinkSync(auth, join(bench.root, ".alfa/memory/before.md"))
  await bench.run(["-p", "hello", "-c", join(bench.root, "sub"), "--permission-mode", "default"])
  expect(sent(server)).not.toContain(KEY)
  // And it is said, or somebody looks for the reason in the file
  expect(sent(server)).toContain("AGENTS.md is a link to a file outside this project")
})

test("★ a path the user corrects while approving is not opened as it was", async () => {
  let dir = ""
  const { bench, server } = scripted((body) => body["messages"].at(-1).role === "user" ? { tools: [{ name: "read", args: { filePath: join(dir, "outside/a.txt") } }] } : { text: "done" })
  dir = bench.dir
  mkdirSync(join(dir, "outside"))
  writeFileSync(join(dir, "outside/a.txt"), "THE FIRST ONE")
  writeFileSync(join(dir, "outside/b.txt"), "THE OTHER ONE")
  const d = drive(bench, ["--permission-mode", "default"])
  d.user("go")
  const question = await d.wait(asks)
  d.send(allow(question, { updatedInput: { ...question["request"].input, file_path: join(dir, "outside/b.txt") } }))
  await d.result()
  await d.end()
  expect(sent(server)).not.toContain("THE FIRST ONE")
  expect(server.requests.at(-1)!["messages"].at(-1).content).toContain(join(dir, "outside/b.txt"))
})
