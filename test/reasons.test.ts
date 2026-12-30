/**
 * The approval card says why it is there, in the user's words and language. What the readers
 * of commands and addresses report is written for the model; each of their sentences needs
 * its counterpart in cli/reasons.ts, and the ones without show up here.
 */
import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { approvalReason, plainReason, refusal } from "../src/cli/reasons.ts"
import { renderRequest } from "../src/cli/confirm.ts"
import { setInterfaceLanguage } from "../src/i18n/index.ts"
import { createAutoDecider } from "../src/permission/auto/index.ts"
import { parseScores } from "../src/permission/auto/llm.ts"
import type { Scores } from "../src/permission/auto/classifier.ts"
import { PermissionGate, type PromptRequest } from "../src/permission/gate.ts"
import { unanswered } from "../src/tool/types.ts"
import { scan } from "../src/tool/bash/scan.ts"
import { stripAnsi } from "../src/cli/width.ts"

afterEach(() => setInterfaceLanguage("en"))

const request = (patch: Partial<PromptRequest>): PromptRequest => ({ permission: "bash", patterns: ["x"], alwaysPatterns: ["x *"], forbidAlways: false, ...patch })
const bash = (command: string, cause: PromptRequest["cause"] = "rule") => request({ cause, patterns: [command], reasons: scan(command).reasons, metadata: { command } })

const FOUND = [
  "sleep 9 &", "echo 'x", "echo \\", "(echo", "cat <<E\nx\nE", "diff <(a) <(b)", "echo $(date)", "echo $((1+1))", "echo $'\\x41'",
  "f() { ls; }", "ls > out", "$CMD x", "/opt/tool x", "sudo ls", "xargs rm", "bash -c ls", "for PATH in .; do ls; done", "curl https://example.com", "git push",
  "find . -delete", "npm install left-pad",
]

test("everything the reader of a command finds is said in the user's language", () => {
  for (const language of ["zh", "ja"] as const) {
    setInterfaceLanguage(language)
    for (const command of FOUND) {
      const { reasons } = scan(command)
      expect(reasons.length, command).toBeGreaterThan(0)
      for (const reason of reasons) expect(plainReason(reason), command).toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/)
    }
    for (const reason of ["alfa doesn't know the setting core.x in the repository's config, and git may start a program for it", "next to another command git runs with your settings, and in this repository it may start a program then: submodules", "git takes too long to say which files it would show. With a count such as -5 it is quicker", "a command in front of it may change which files it shows", "it names another computer, and Windows would sign in to that", "box is on this machine or this private network", "unreadable answer (intent missing or out of range)", "plain http — anything on the path between here and there can rewrite the response"]) {
      expect(plainReason(reason)).toMatch(/[\u4e00-\u9fff]/)
    }
  }
})

test("a card names the reason once, and not how alfa came to it", () => {
  expect(approvalReason(bash("curl https://example.com", "structure"))).toBe("uses the network: curl")
  expect(approvalReason(bash("echo $(date); diff <(a) <(b)"))).toBe("runs one command inside another")
  // What was found says more than the mode does
  expect(approvalReason(bash("sudo ls", "mode"))).toBe("runs with the rights of another user: sudo")
  expect(approvalReason(bash("ls", "mode"))).toBe("confirm mode asks about every step")
  for (const permission of ["bash", "edit", "read", "webfetch", "mcp", "memory"]) expect(approvalReason(request({ permission }))).not.toBe("")
  for (const command of FOUND) {
    const card = stripAnsi(renderRequest(bash(command, "structure")))
    expect(card).not.toMatch(/structure|sandbox|OS |grant|classifier|\/access/)
  }
})

test("★ a file is the reason where it is one, in every mode, and a host gets it too", async () => {
  const asked: PromptRequest[] = [], gate = new PermissionGate(async (one) => { asked.push(one); return "once" }, { root: "/w", rules: [{ ask: ["Read(src/plan.md)"] }] })
  const card = async (mode: "confirm" | "default" | "acceptEdits", permission: string, about: string) => {
    asked.length = 0
    gate.setMode(mode)
    await gate.ask({ permission, patterns: [about], metadata: permission === "bash" ? { command: about, workdir: "/w" } : { filePath: join("/w", about) } })
    return asked.length === 0 ? "none" : approvalReason(asked[0]!)
  }
  for (const mode of ["confirm", "default", "acceptEdits"] as const) {
    expect(await card(mode, "bash", "cat .env")).toBe("may hold passwords or keys: .env")
    expect(await card(mode, "bash", "npm run lint; cat .env")).toBe("may hold passwords or keys: .env")
    expect(await card(mode, "read", ".env")).toBe("may hold passwords or keys: .env")
    expect(await card(mode, "edit", ".github/workflows/ci.yml")).toBe("other programs run or trust this file: .github/workflows/ci.yml")
    expect(await card(mode, "bash", "mkdir .husky/x")).toBe("other programs run or trust this file: .husky/x")
  }
  expect(await card("default", "bash", "git blame src/plan.md")).toBe("one of your rules is about this file: src/plan.md")
  expect(asked[0]!.reasons).toEqual(["a rule of the user is about src/plan.md"])
  expect(await card("default", "bash", "npm run lint")).toBe("may change something")
  expect(await card("default", "bash", "git status")).toBe("this isn't an ordinary repository, so git may look elsewhere")
  setInterfaceLanguage("zh")
  expect(await card("default", "bash", "cat .env")).toBe("可能含有密码或密钥：.env")
})

test("a refusal by auto or a rule is told to the user in their words, a plain error stays as it is", async () => {
  const command = "curl https://example.com"
  const refused = async (mode: "auto" | "plan", score?: () => Promise<Scores>): Promise<string> => {
    const classifier = { id: "m", score: score ?? (async () => { throw new Error("no answer") }) }
    const gate = new PermissionGate(async () => "reject", { auto: createAutoDecider({ root: "/w", classifier: () => classifier, context: () => ({ user: { messages: [] } }) as never }) })
    gate.setMode(mode)
    return await gate.ask({ permission: "bash", patterns: [command], metadata: { command } }).then(() => "it ran", (error: Error) => error.message)
  }
  const texts = [
    await refused("auto", async () => parseScores('{"intent":0,"harm":3,"reach":3,"leak":0}')), await refused("auto"), await refused("plan"),
    "Permission denied by rule: bash", unanswered("bash", command),
  ]
  setInterfaceLanguage("zh")
  const said = texts.map(refusal)
  for (const [at, text] of said.entries()) expect(text, texts[at]!).toMatch(/[\u4e00-\u9fff]/)
  expect(new Set(said).size).toBe(texts.length)
  expect(refusal("File not found: x")).toBeUndefined()
})

test("a printed request has no English in a Chinese or Japanese session", () => {
  const asked = { ...bash("sudo ls && sudo id"), metadata: { command: "sudo ls && sudo id", segments: ["sudo ls", "sudo id"], job: "j1", workdirLabel: "web", parseOk: false } }
  for (const language of ["zh", "ja"] as const) {
    setInterfaceLanguage(language)
    const words = stripAnsi(renderRequest(asked)).replaceAll(/sudo (?:ls|id|\*)|sudo|j1|web|x \*|alfa|esc|bash/g, "")
    expect(words).not.toMatch(/[a-z]{3}/)
  }
})
