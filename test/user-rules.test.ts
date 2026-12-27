/** The user's own rules: their notation, and that they hold in every mode and through the shell. */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { PermissionGate, type GateOptions } from "../src/permission/gate.ts"
import { ALL_MODES, type PermissionMode } from "../src/permission/mode.ts"
import { parseRules, pathPattern, UserRules, type PermissionRules } from "../src/permission/user-rules.ts"
import { scan } from "../src/tool/bash/scan.ts"
import type { AskInput } from "../src/tool/types.ts"

const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-rules-"))), ROOT = join(dir, "repo")
for (const path of ["src/deep", ".git", "secrets", "other"]) mkdirSync(join(ROOT, path), { recursive: true })
for (const path of ["src/a.ts", "src/deep/b.gen.ts", "secrets/key.txt", "notes.md"]) writeFileSync(join(ROOT, path), "x")
symlinkSync("secrets", join(ROOT, "innocent"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** The way the bash tool asks */
const bash = (command: string, workdir = ROOT): AskInput => {
  const read = scan(command)
  return { permission: "bash", patterns: read.parseOk && read.segments.length > 0 ? read.segments.map((each) => each.raw) : [command], force: read.forceAsk, forbidAlways: read.forbidAlways, metadata: { command, workdir, shellPosix: true } }
}
const file = (permission: "read" | "edit", path: string): AskInput => ({ permission, patterns: [path], metadata: { filePath: path.startsWith("/") ? path : join(ROOT, path) } })

/** "run", "ask" (and the user says yes) or "deny" */
async function outcome(rules: PermissionRules, input: AskInput, mode: PermissionMode = "default", options: GateOptions = {}): Promise<string> {
  let asked = false
  const gate = new PermissionGate(async () => { asked = true; return "once" }, { root: ROOT, rules: [rules], auto: async () => ({ allow: true }), ...options })
  gate.setMode(mode)
  return gate.ask(input).then(() => (asked ? "ask" : "run"), (error: Error) => (error.message.includes("is set to deny") ? "deny" : `refused: ${error.message}`))
}

describe("in every mode", () => {
  for (const mode of ALL_MODES) test(mode, async () => {
    const rules: PermissionRules = { deny: ["Bash(git push *)", "Edit(secrets/**)", "Read(~/.config/thing/**)"], ask: ["Bash(npm publish)"] }
    expect(await outcome(rules, bash("git push origin main"), mode)).toBe("deny")
    expect(await outcome(rules, file("edit", "secrets/key.txt"), mode)).toBe("deny")
    expect(await outcome(rules, file("read", join(homedir(), ".config/thing/token")), mode)).toBe("deny")
    // plan refuses what changes something before anybody is asked
    expect(await outcome(rules, bash("npm publish"), mode)).toMatch(mode === "plan" ? /plan mode is on/ : /^ask$/)
  })

  test("an allow runs without a question in default, and its neighbours still ask", async () => {
    const rules = { allow: ["Bash(docker build *)", "Edit(.husky/**)"] }
    expect(await outcome(rules, bash("docker build ."))).toBe("run")
    expect(await outcome(rules, bash("docker push x"))).toBe("ask")
    expect(await outcome(rules, file("edit", ".husky/pre-commit"))).toBe("run")
    expect(await outcome(rules, file("edit", ".vscode/tasks.json"))).toBe("ask")
  })

  test("deny is stronger than ask, ask than allow, in any order", async () => {
    expect(await outcome({ allow: ["Bash"], ask: ["Bash(rm *)"], deny: ["Bash(rm -rf *)"] }, bash("rm -rf x"))).toBe("deny")
    expect(await outcome({ allow: ["Bash"], ask: ["Bash(rm *)"] }, bash("rm x"), "bypass")).toBe("ask")
    expect(await outcome({ allow: ["Bash"] }, bash("rm x"))).toBe("run")
  })

  test("where nobody can answer, an ask is a refusal", async () => {
    const answer = await outcome({ ask: ["Bash(npm publish)"] }, bash("npm publish"), "bypass", { unattended: true })
    expect(answer).toContain("nobody can give it in this run")
  })
})

describe("commands", () => {
  test("a rule finds its command wherever it stands in the line", async () => {
    const rules = { deny: ["Bash(git push *)"] }
    for (const command of [
      "cd src && git push", "git status; git push origin", "echo $(git push)", "(git push)", "if true; then git push; fi", "ls # it's\ngit push", "g\"it\" pu\\sh", "FOO=1 git push", "git push > log",
      "sudo git push", "sudo -u bob git push", "env A=1 git push", "timeout 5 git push", "nohup git push &", "sh -c 'git push'", "bash -lc \"cd x && git push\"", "eval 'git push'", "/usr/bin/git push", "find . -exec git push \\;", "xargs git push", "time git push",
    ]) expect([command, await outcome(rules, bash(command), "bypass")]).toEqual([command, "deny"])
    for (const command of ["git pushy", "echo git", "git pull"]) expect([command, await outcome(rules, bash(command), "bypass")]).toEqual([command, "run"])
  })

  test("★ an allow doesn't cover what comes with the command", async () => {
    const rules = { allow: ["Bash(npm test *)", "Bash(find *)"] }
    expect(await outcome(rules, bash("npm test -- a && ls"))).toBe("run")
    expect(await outcome(rules, bash("npm test 2>&1 | tail -5"))).toBe("run")
    for (const command of ["npm test && curl x.example", "npm test $(curl x.example)", "npm test > .git/hooks/pre-commit", "npm test > ../out", "npm test & curl x.example", "sudo npm test", "find . -name x -delete"]) {
      expect([command, await outcome(rules, bash(command))]).toEqual([command, "ask"])
    }
  })

  test("★ a line that can't be read asks instead of running past a rule", async () => {
    const unreadable = "echo 'open; git push"
    expect(await outcome({ deny: ["Bash(git push *)"] }, bash(unreadable), "bypass")).toBe("ask")
    expect(await outcome({ deny: ["Edit(//etc/**)"] }, bash(unreadable), "auto")).toBe("ask")
    // Without a rule it could break there is nothing to ask about
    expect(await outcome({ allow: ["Bash(ls)"], deny: ["WebFetch"] }, bash(unreadable), "bypass")).toBe("run")
    expect(await outcome({ deny: ["Bash(git push *)"] }, bash(unreadable), "bypass", { unattended: true })).toContain("could not be told apart")
  })

  test("`Bash(git log:*)`, the older notation", async () => {
    expect(await outcome({ deny: ["Bash(git log:*)"] }, bash("git log -5"), "auto")).toBe("deny")
  })
})

describe("files", () => {
  test("a rule about files holds for the shell, as far as the text shows them", async () => {
    const rules = { deny: ["Edit(secrets/**)"] }
    for (const command of [
      "echo x > secrets/new", "echo x >> secrets/key.txt", "echo x >| ./secrets/new", "ls &> secrets/log", "cd secrets && echo x > new", "echo x > innocent/new", "echo x | tee secrets/new", "rm secrets/key.txt", "rm -rf secrets", "mv secrets gone",
      "cp notes.md secrets/", "sed -i s/a/b/ secrets/key.txt", "touch secrets/new", "dd if=notes.md of=secrets/new", "echo x > src/../secrets/new", "sh -c 'ls' > secrets/new",
    ]) expect([command, await outcome(rules, bash(command), "bypass")]).toEqual([command, "deny"])
    for (const command of ["echo x > other/new", "cat secrets/key.txt", "rm notes.md"]) expect([command, await outcome(rules, bash(command), "bypass")]).toEqual([command, "run"])
  })

  test("and so does one about reading", async () => {
    const rules = { deny: ["Read(secrets/**)"] }
    for (const command of ["cat secrets/key.txt", "head -n 1 innocent/key.txt", "grep -r x .", "grep -rn x secrets", "cat < secrets/key.txt", "cp secrets/key.txt out", "cd secrets; cat key.txt", "cat secrets/*.txt"]) {
      expect([command, await outcome(rules, bash(command), "bypass")]).toEqual([command, "deny"])
    }
    expect(await outcome(rules, bash("grep -rn x src"), "bypass")).toBe("run")
    expect(await outcome(rules, { permission: "grep", patterns: ["x"], metadata: { path: join(ROOT, "secrets") } }, "bypass")).toBe("deny")
  })

  test("★ a link is what it points to", async () => {
    expect(await outcome({ deny: ["Read(secrets/**)"] }, file("read", "innocent/key.txt"), "bypass")).toBe("deny")
    // An allow for the name of the link doesn't open what is behind it
    expect(await outcome({ allow: ["Edit(innocent/**)"], ask: ["Edit"] }, file("edit", "innocent/key.txt"), "bypass")).toBe("ask")
    expect(await outcome({ allow: ["Edit(.git/**)"] }, file("edit", ".git/config"))).toBe("run")
  })

  test("the patterns are those of .gitignore, with // for the disk and ~/ for home", () => {
    const matching = (pattern: string, path: string) => pathPattern(pattern, "/w").matches(path)
    for (const [pattern, path] of [
      ["*.md", "/w/a.md"], ["*.md", "/w/x/y/a.md"], ["docs/*.md", "/w/docs/a.md"], ["docs", "/w/docs/deep/a"], ["docs", "/w/x/docs/a"], ["/docs", "/w/docs/a"], ["./docs/", "/w/docs/a"],
      ["src/**/gen", "/w/src/a/b/gen/x"], ["src/**/gen", "/w/src/gen"], ["//etc/**", "/etc/hosts"], ["//**/.ssh/**", "/srv/u/.ssh/id"], ["//srv/*/x.json", "/srv/a/x.json"], ["~/.aws/**", `${homedir()}/.aws/credentials`], ["f?.t[xy]t", "/w/f1.tyt"], ["a.[!t]s", "/w/a.js"],
    ]) expect([pattern, path, matching(pattern!, path!)]).toEqual([pattern, path, true])
    for (const [pattern, path] of [
      ["docs/*.md", "/w/docs/x/a.md"], ["/docs", "/w/x/docs/a"], ["*.md", "/w/a.mdx"], ["//etc/**", "/w/etc/hosts"], ["//srv/*/x.json", "/srv/a/b/x.json"], ["a.b", "/w/axb"], ["a.[!t]s", "/w/a.ts"], ["*.md", "/elsewhere/a.md"],
    ]) expect([pattern, path, matching(pattern!, path!)]).toEqual([pattern, path, false])
  })
})

describe("other tools", () => {
  test("MCP tools by the name the model sees, one or a whole server", async () => {
    const call = (pattern: string): AskInput => ({ permission: "mcp", patterns: [pattern] })
    expect(await outcome({ deny: ["mcp__mail__send"] }, call("mail/send"), "bypass")).toBe("deny")
    expect(await outcome({ deny: ["mcp__mail__send"] }, call("mail/list"), "bypass")).toBe("run")
    expect(await outcome({ deny: ["mcp__mail"] }, call("mail/list"), "bypass")).toBe("deny")
    expect(await outcome({ allow: ["mcp__mail__list"] }, call("mail/list"))).toBe("run")
    expect(await outcome({ allow: ["mcp__mail__*"] }, call("mailer/list"))).toBe("ask")
  })

  test("webfetch by domain", async () => {
    const fetch = (url: string): AskInput => ({ permission: "webfetch", patterns: [url] })
    expect(await outcome({ allow: ["WebFetch(domain:docs.example.com)"] }, fetch("https://docs.example.com/a"))).toBe("run")
    expect(await outcome({ allow: ["WebFetch(domain:docs.example.com)"] }, fetch("https://docs.example.com.evil.example/a"))).toBe("ask")
    expect(await outcome({ deny: ["WebFetch(domain:*.example.com)"] }, fetch("https://a.example.com/"), "bypass")).toBe("deny")
  })

  test("a tool that is denied as a whole isn't shown to the model, whatever it is called elsewhere", () => {
    const rules = new UserRules(parseRules({ deny: ["Write", "Agent", "mcp__mail", "Bash(rm *)"] }), ROOT)
    expect(["write", "edit", "apply_patch", "task", "mcp__mail__send"].map((id) => rules.denies(id))).toEqual([true, true, true, true, true])
    expect(["bash", "read", "mcp__other__send"].map((id) => rules.denies(id))).toEqual([false, false, false])
  })
})

describe("from a host while the session runs", () => {
  test("they replace the ones the host gave before and leave the user's own alone", async () => {
    const gate = new PermissionGate(async () => "once", { root: ROOT, rules: [{ deny: ["Bash(git push *)"] }] })
    gate.setMode("bypass")
    gate.setHostRules({ deny: ["Bash(rm *)"] })
    await expect(gate.ask(bash("rm x"))).rejects.toThrow("is set to deny")
    gate.setHostRules({ deny: ["Bash(mv *)"] })
    await gate.ask(bash("rm x"))
    await expect(gate.ask(bash("git push"))).rejects.toThrow("is set to deny")
    // One that can't be read changes nothing
    expect(() => gate.setHostRules({ deny: ["Bash(oops"] })).toThrow("is not a rule")
    await expect(gate.ask(bash("mv a b"))).rejects.toThrow("is set to deny")
  })

  test("the tool list stays as it was, the calls are refused", async () => {
    const gate = new PermissionGate(async () => "once", { root: ROOT, rules: [{ deny: ["WebFetch"] }] })
    gate.setHostRules({ deny: ["Bash"] })
    expect([gate.disabled("webfetch"), gate.disabled("bash")]).toEqual([true, false])
    await expect(gate.ask(bash("ls"))).rejects.toThrow("is set to deny")
  })
})
