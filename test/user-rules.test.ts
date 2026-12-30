/** The user's own rules: their notation, and that they hold in every mode. What they cover in a shell line is in rules-shell.test.ts. */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { PermissionGate, type GateOptions } from "../src/permission/gate.ts"
import { ALL_MODES, type PermissionMode } from "../src/permission/mode.ts"
import { parseRules, pathPattern, UserRules, type PermissionRules } from "../src/permission/user-rules.ts"
import { scan } from "../src/tool/bash/scan.ts"
import { registerBuiltins } from "../src/tool/builtin.ts"
import { ToolRegistry } from "../src/tool/registry.ts"
import type { AskInput } from "../src/tool/types.ts"

const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-rules-"))), ROOT = join(dir, "repo")
for (const path of ["src/deep", ".git", "secrets", "other"]) mkdirSync(join(ROOT, path), { recursive: true })
for (const path of ["src/a.ts", "src/deep/b.gen.ts", "secrets/key.txt", "notes.md"]) writeFileSync(join(ROOT, path), "x")
symlinkSync("secrets", join(ROOT, "innocent"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** The way the bash tool asks */
const bash = (command: string, workdir = ROOT): AskInput => {
  const read = scan(command)
  return { permission: "bash", patterns: read.parseOk && read.segments.length > 0 ? read.segments.map((each) => each.raw) : [command], metadata: { command, workdir, shellPosix: true } }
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

describe("files", () => {
  test("a tool that searches a folder reads it", async () => {
    const grep = (path: string): AskInput => ({ permission: "grep", patterns: ["x"], metadata: { path: join(ROOT, path) } })
    expect(await outcome({ deny: ["Read(secrets/**)"] }, grep("secrets"), "bypass")).toBe("deny")
    expect(await outcome({ deny: ["Read(secrets/**)"] }, grep("src"), "bypass")).toBe("run")
    // It leaves the files of an ask out and names them; the question comes with read. After a yes to this one it found nothing
    expect(await outcome({ ask: ["Read(secrets/**)"] }, grep("secrets"), "bypass")).toBe("run")
  })

  test("★ a link is what it points to", async () => {
    expect(await outcome({ deny: ["Read(secrets/**)"] }, file("read", "innocent/key.txt"), "bypass")).toBe("deny")
    // An allow for the name of the link doesn't open what is behind it
    expect(await outcome({ deny: ["Read(innocent)"] }, file("read", "innocent/key.txt"), "bypass")).toBe("deny")
    expect(await outcome({ allow: ["Edit(innocent/**)"], ask: ["Edit"] }, file("edit", "innocent/key.txt"), "bypass")).toBe("ask")
    expect(await outcome({ allow: ["Edit(.git/**)"] }, file("edit", ".git/config"))).toBe("run")
  })

  test("the patterns are those of .gitignore, with // for the disk and ~/ for home", () => {
    const matching = (pattern: string, path: string) => pathPattern(pattern, "/w")(path)
    for (const [pattern, path] of [
      ["*.md", "/w/a.md"], ["*.md", "/w/x/y/a.md"], ["docs/*.md", "/w/docs/a.md"], ["docs", "/w/docs/deep/a"], ["docs", "/w/x/docs/a"], ["/docs", "/w/docs/a"], ["./docs/", "/w/docs/a"],
      ["src/**/gen", "/w/src/a/b/gen/x"], ["src/**/gen", "/w/src/gen"], ["//etc/**", "/etc/hosts"], ["//**/.ssh/**", "/srv/u/.ssh/id"], ["//srv/*/x.json", "/srv/a/x.json"], ["~/.aws/**", `${homedir()}/.aws/credentials`], ["f?.t[xy]t", "/w/f1.tyt"], ["a.[!t]s", "/w/a.js"], ["docs/**", "/w/docs"], [".", "/w/x/y"], ["./", "/w"], ["**", "/w/x"], ["f\\[1\\]", "/w/f[1]"], ["v[0-9]", "/w/v7"],
    ]) expect([pattern, path, matching(pattern!, path!)]).toEqual([pattern, path, true])
    for (const [pattern, path] of [
      ["docs/*.md", "/w/docs/x/a.md"], ["/docs", "/w/x/docs/a"], ["*.md", "/w/a.mdx"], ["//etc/**", "/w/etc/hosts"], ["//srv/*/x.json", "/srv/a/b/x.json"], ["a.b", "/w/axb"], ["a.[!t]s", "/w/a.ts"], ["*.md", "/elsewhere/a.md"], ["docs/*", "/w/docs"], [".", "/x"], ["v[0-9]", "/w/vx"],
    ]) expect([pattern, path, matching(pattern!, path!)]).toEqual([pattern, path, false])
  })

  test("★ a folder in brackets is that folder, as web frameworks name them, and a class of letters stays one", async () => {
    for (const path of ["app/[id]/page.tsx", "app/[...slug]/page.tsx", "app/[[...all]]/page.tsx", "app/(shop)/[cart]/page.tsx", "app/i/page.tsx", "pages/[user].tsx", "v1/a", "logs/a1.txt"]) { mkdirSync(join(ROOT, path, ".."), { recursive: true }); writeFileSync(join(ROOT, path), "x") }
    const edits = (rule: string, path: string) => outcome({ deny: [`Edit(${rule})`] }, file("edit", path), "bypass")
    for (const [rule, path] of [
      ["app/[id]/page.tsx", "app/[id]/page.tsx"], ["app/[id]/**", "app/[id]/new.tsx"], ["app/[id]", "app/[id]/page.tsx"], ["**/[id]/page.tsx", "app/[id]/page.tsx"], ["app/[...slug]/**", "app/[...slug]/page.tsx"], ["app/[[...all]]/page.tsx", "app/[[...all]]/page.tsx"], ["app/(shop)/[cart]/*", "app/(shop)/[cart]/page.tsx"], ["pages/[user].tsx", "pages/[user].tsx"], ["app/\\[id\\]/**", "app/[id]/page.tsx"], ["logs/[z-a].txt", "logs/[z-a].txt"],
      // Not there yet when the rule was read, and made by the very call
      ["app/[lang]/page.tsx", "app/[lang]/page.tsx"], ["app/[lang]/**", "app/[lang]/x/y.tsx"],
      ["v[0-9]/a", "v1/a"], ["logs/[ab]*.txt", "logs/a1.txt"], ["logs/[!b]1.txt", "logs/a1.txt"],
    ] as const) expect([rule, path, await edits(rule, path)]).toEqual([rule, path, "deny"])
    // One that is there is meant, and so is one that nobody would write as letters
    for (const [rule, path] of [["app/[id]/page.tsx", "app/i/page.tsx"], ["app/[...slug]/page.tsx", "app/s/page.tsx"], ["app/[id]/page.tsx", "app/[id]/layout.tsx"], ["logs/[bc]1.txt", "logs/a1.txt"]] as const) expect([rule, path, await edits(rule, path)]).toEqual([rule, path, "run"])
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
    for (const [rule, url] of [["domain:docs.example.com", "https://docs.example.com./a"], ["domain:docs.example.com.", "https://docs.example.com/a"], ["domain: DOCS.example.com", "https://docs.example.com/a"], ["https://docs.example.com/*", "https://docs.example.com./a"], ["domain:münchen.example", "https://münchen.example/a"], ["domain:*.münchen.example", "https://www.xn--mnchen-3ya.example/a"]] as const) {
      expect([rule, url, await outcome({ deny: [`WebFetch(${rule})`] }, fetch(url), "bypass")]).toEqual([rule, url, "deny"])
    }
  })

  test("a tool that is denied as a whole isn't shown to the model, whatever it is called elsewhere", () => {
    const rules = new UserRules(parseRules({ deny: ["Write", "Agent", "mcp__mail", "Bash(rm *)"] }), ROOT)
    expect(["write", "edit", "apply_patch", "task", "mcp__mail__send"].map((id) => rules.denies(id))).toEqual([true, true, true, true, true])
    expect(["bash", "read", "mcp__other__send"].map((id) => rules.denies(id))).toEqual([false, false, false])
  })
})

describe("a mistake in a rule is no rule that protects nothing", () => {
  test("★ a name no tool has is an error, with the one that was probably meant", () => {
    expect(() => parseRules({ deny: ["Reed(.env)"] })).toThrow('"Reed(.env)": there is no tool called Reed. Did you mean Read?')
    expect(() => parseRules({ ask: ["Bsah(rm *)"] })).toThrow("Did you mean Bash?")
    expect(() => parseRules({ deny: ["Execute(rm *)"] })).toThrow("there is no tool called Execute.")
    // Never asked about, so a pattern in it would never be looked at
    expect(() => parseRules({ deny: ["Skill(evil)"] })).toThrow("only deny it as a whole")
    // What the approval card shows for one, and no rule
    expect(() => parseRules({ deny: ["mcp(github/*)"] })).toThrow('"mcp__server__tool"')
  })

  test("★ a pattern that nothing can match is an error that says how to write it", () => {
    const wrong: Record<string, string[]> = {
      "a bracket has no partner": ["Bash(rm (x *)", "Bash(rm *))", "Edit(app/[id/page.tsx)", "Read(a]b)", "Edit(a(b.txt)"],
      "one command at a time": ["Bash(curl * | sh)", "Bash(npm run build && npm publish)", "Bash(* > *)", "Bash(a; b)"],
      "Bash(rm *)": ["Bash('rm *')", "Bash(\"rm *\")", "Bash(`rm *`)"], "more than one command": ["Bash(git push *, npm publish *)", "Bash(rm *, git push *)", "Bash(rm, git)", "Bash(curl,wget)", "Bash(rm *,mv *)", "Bash(git push,git pull)"], "it names no site": ["WebFetch(domain:)"], "home folder of somebody else": ["Read(~bob/x)"], "more than one site": ["WebFetch(domain:a.com,b.com)", "WebFetch(domain:a.com|b.com)"], "domain:*.example.com": ["WebFetch(domain:.example.com)"],
      "more than one path": ["Edit(README.md,package.json)", "Edit(victim|x)", "Edit(*.pem *.key)", "Edit(*.(pem|key))", "Read(one, two)", "Edit(@(a|b))", "Read(**/.env, **/*.pem)", "Read(.env ~/.ssh/**)", "Edit(src/a.ts src/b.ts)", "Read(.env id_rsa)"], "more than one rule": ["Bash(rm *), Bash(mv *)", "Bash(rm *) Bash(mv *)"],
      "Write one rule for each": ["Edit(a/{b,c})", "Read(**/*.{ts,js})", "Edit(src/a, src/b)"], "~/": ["Read($HOME/.ssh/**)", "Read(${HOME}/.ssh/**)"], '"!" has no meaning': ["Edit(!src/**)"],
      "Read(secrets/**)": ["Grep(secrets/**)", "Glob(secrets/**)"], "domain:example.com": ["WebFetch(example.com)", "WebFetch(example.com/*)", "WebFetch(domain:https://example.com)", "WebFetch(domain:example.com/*)"], 'Write "Agent" for all of it': ["Agent(general)"], 'Write "Memory"': ["Memory(x)"],
    }
    for (const [says, rules] of Object.entries(wrong)) for (const rule of rules) for (const action of ["deny", "ask"] as const) expect(() => parseRules({ [action]: [rule] }), rule).toThrow(says)
    // An allow that matches nothing leaves nothing open, and lists written for another agent have such
    expect(parseRules({ allow: Object.values(wrong).flat().filter((rule) => !/\) ?,? ?Bash/.test(rule)) }).length).toBeGreaterThan(15)
    for (const fine of ["Bash(echo 'a && b' *)", "Bash(git log --format='%h | %s' *)", "Bash(kubectl get pods,svc *)", "Bash(git log --format=%h,%an *)", "Bash(echo 'a, b' *)", "Read(one? two)", "Read(~/Library/Application Support/**)", "Edit(app/(auth)/page.tsx)", "Edit(My Report *.docx)", "Read(docs/My File.md)", "Read(Dr. Smith/x)", "Edit(a{b}.ts)", "WebFetch(https://example.com/*)", "WebFetch(*)", "Grep(TODO)", "Agent(*)", "Bash(npm run build:*)"]) expect([fine, parseRules({ deny: [fine] }).length]).toEqual([fine, 1])
  })

  test("a comma or a bar in the name of a file that is there is a part of it", () => {
    for (const name of ["one,two", "a|b", "x, y.md"]) {
      expect(() => parseRules({ deny: [`Edit(${name})`] }, ROOT), name).toThrow("more than one path")
      writeFileSync(join(ROOT, name), "")
      expect([name, parseRules({ deny: [`Edit(${name})`] }, ROOT).length]).toEqual([name, 1])
      rmSync(join(ROOT, name))
    }
  })

  test("★ a command or a site by its name alone, in a deny or an ask, is that with anything behind it", async () => {
    const fetch = (url: string): AskInput => ({ permission: "webfetch", patterns: [url] })
    for (const [rule, command] of [["Bash(git push)", "git push origin main"], ["Bash(rm)", "rm notes.md"], ["Bash(curl)", "curl https://x.example"], ["Bash(npm publish)", "npm publish --access public"], ["Bash(git push)", "git push"]] as const) {
      expect([rule, command, await outcome({ deny: [rule] }, bash(command), "bypass")]).toEqual([rule, command, "deny"])
      expect([rule, command, await outcome({ ask: [rule] }, bash(command), "bypass")]).toEqual([rule, command, "ask"])
    }
    expect(await outcome({ deny: ["Bash(git push)"] }, bash("git pushy"), "bypass")).toBe("run")
    // An allow is for what it says
    expect(await outcome({ allow: ["Bash(npm test)"] }, bash("npm test"))).toBe("run")
    expect(await outcome({ allow: ["Bash(npm test)"] }, bash("npm test -- --run x"))).toBe("ask")
    for (const rule of ["https://example.com", "https://example.com/", "HTTPS://Example.com:443/a", "https://example.com/*"]) expect([rule, await outcome({ deny: [`WebFetch(${rule})`] }, fetch("https://example.com/a"), "bypass")]).toEqual([rule, "deny"])
    expect(await outcome({ allow: ["WebFetch(https://example.com)"] }, fetch("https://example.com/"))).toBe("run")
    expect(await outcome({ allow: ["WebFetch(https://example.com)"] }, fetch("https://example.com/a"))).toBe("ask")
  })

  test("★ `/etc` is a folder of the project, and whoever has none meant the computer's", () => {
    for (const rule of ["Read(/etc/passwd)", `Edit(/${ROOT.split("/")[1]}/x/**)`]) expect(() => parseRules({ deny: [rule] }, ROOT), rule).toThrow(rule.replace("(", "(/"))
    expect(parseRules({ deny: ["Read(/src/**)", "Read(/nothing/there)", "Read(//etc/passwd)"] }, ROOT)).toHaveLength(3)
    mkdirSync(join(ROOT, "etc"))
    expect(parseRules({ deny: ["Read(/etc/passwd)"] }, ROOT)).toHaveLength(1)
  })

  test("the names of every tool there is are known, and those a list written for another agent has", () => {
    const names = registerBuiltins(new ToolRegistry()).ids()
    expect(names.length).toBeGreaterThan(10)
    expect(parseRules({ deny: [...names, "x_mine", "mcp__mail", "KillShell", "TaskCreate", "ToolSearch"] })).toHaveLength(names.length + 5)
    // An allow for something unknown opens nothing
    expect(parseRules({ allow: ["Whatever(x)"] })).toHaveLength(1)
  })

  test("an extension's tool is named as the model sees it", async () => {
    const call: AskInput = { permission: "extension", patterns: ["x_mine"] }
    expect(await outcome({ deny: ["x_mine"] }, call, "bypass")).toBe("deny")
    expect(await outcome({ deny: ["x_other"] }, call, "bypass")).toBe("run")
  })

  test("the rules in force can be listed", () => {
    const gate = new PermissionGate(async () => "once", { root: ROOT, rules: [{ allow: ["Bash(ls)"], deny: ["Read(.env)"] }] })
    gate.setHostRules({ ask: ["WebFetch"] })
    expect(gate.listRules().map((rule) => `${rule.action} ${rule.text}`)).toEqual(["deny Read(.env)", "ask WebFetch", "allow Bash(ls)"])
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
