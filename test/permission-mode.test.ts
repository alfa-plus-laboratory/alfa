/**
 * Permission modes and their interaction with the configurable rules.
 *
 * In auto, an injected classifier decides whether to ask; these tests only call the
 * permission decision and never execute a dangerous command. default/confirm keep the
 * deny rules, auto writes no grants, and the original rules must come back after
 * switching back.
 *
 * Permission modes accept only their own names, alfa's and a host's.
 */
import { describe, expect, test } from "bun:test"
import { PermissionGate, type GateOptions, type PromptRequest } from "../src/permission/gate.ts"
import { ALL_MODES, fromWireMode, MODE_NAMES, MODES, nextMode, normalizeMode, parseMode, WIRE_MODES, wireMode } from "../src/permission/mode.ts"
import { createToolContext } from "../src/tool/context.ts"
import { ExitPlanTool } from "../src/tool/exit-plan.ts"
import { PermissionDeniedError, type AskDecision, type AskInput } from "../src/tool/types.ts"

// ───────────────────────────────────────────── the modes themselves

describe("Modes", () => {
  test("strictest to loosest, cycling back to the start", () => {
    expect(MODES).toEqual(["confirm", "default", "acceptEdits", "plan", "auto"])
    expect(MODES.map(nextMode)).toEqual(["default", "acceptEdits", "plan", "auto", "confirm"])
  })

  test("★ shift-tab never lands on bypass, and leaves it for the strictest mode", () => {
    expect(MODES).not.toContain("bypass")
    expect(ALL_MODES).toContain("bypass")
    expect(nextMode("bypass")).toBe("confirm")
  })

  test("★ only current names are accepted; no command compatibility kept for trust", () => {
    expect(normalizeMode(" auto ")).toBe("auto")
    expect(MODES).not.toContain("trust")
    expect(normalizeMode("trust")).toBeUndefined()
    expect(normalizeMode("yolo")).toBeUndefined()
  })

  test("a host's names for the modes, there and back", () => {
    for (const name of WIRE_MODES) {
      const { mode, dontAsk } = fromWireMode(name)!
      expect(wireMode(mode, dontAsk)).toBe(name)
    }
    expect(fromWireMode("bypassPermissions")).toEqual({ mode: "bypass", dontAsk: false })
    expect(fromWireMode("dontAsk")).toEqual({ mode: "default", dontAsk: true })
    expect([fromWireMode("confirm"), fromWireMode("yolo")]).toEqual([undefined, undefined])
    expect(wireMode("confirm")).toBe("default")
  })

  test("--permission takes alfa's names and a host's, whatever the capitals", () => {
    for (const name of MODE_NAMES) expect(parseMode(name)).toEqual({ mode: name === "dontAsk" ? "default" : name as (typeof ALL_MODES)[number], dontAsk: name === "dontAsk" })
    expect(parseMode("acceptedits")).toEqual({ mode: "acceptEdits", dontAsk: false })
    expect(parseMode("bypassPermissions")).toEqual({ mode: "bypass", dontAsk: false })
    expect(parseMode("yolo")).toBeUndefined()
  })

  test("a bare gate defaults to default — full permissions must be wired up explicitly by the host", () => {
    expect(new PermissionGate(async () => "reject").permissionMode).toBe("default")
  })
})

// ───────────────────────────────────────────── confirm

describe("confirm mode", () => {
  test("★ asks even when the rules say allow", async () => {
    let asked = 0
    const gate = new PermissionGate(async () => {
      asked++
      return "once"
    })
    gate.setMode("confirm")
    await gate.ask({ permission: "read", patterns: ["src/a.ts"] })
    expect(asked).toBe(1)
  })

  test("★ the ask tool isn't confirmed first — approving it was asking whether it may ask", async () => {
    let asked = 0
    const gate = new PermissionGate(async () => {
      asked++
      return "once"
    })
    gate.setMode("confirm")
    await gate.ask({ permission: "ask", patterns: ["*"] })
    expect(asked).toBe(0)
    // Only the blanket pull skips it: a rule the user wrote for it still holds
    gate.setHostRules({ ask: ["ask"] })
    await gate.ask({ permission: "ask", patterns: ["*"] })
    expect(asked).toBe(1)
    gate.setHostRules({ deny: ["ask"] })
    await expect(gate.ask({ permission: "ask", patterns: ["*"] })).rejects.toBeInstanceOf(PermissionDeniedError)
  })

  test("a file outside the workspace is no exception: nothing is offered for longer than this time, but for an SSH host", async () => {
    const asked: PromptRequest[] = [], gate = new PermissionGate(async (request) => { asked.push(request); return "always" })
    const put = (permission: string) => gate.put({ permission, patterns: ["/x"], alwaysPatterns: ["/x"], forbidAlways: false })
    gate.setMode("confirm")
    expect([await put("path.read"), await put("path.write"), await put("ssh.host")]).toEqual(["once", "once", "always"])
    gate.setMode("default")
    expect(await put("path.read")).toBe("always")
    expect(asked.map((request) => [request.permission, request.forbidAlways])).toEqual([["path.read", true], ["path.write", true], ["ssh.host", false], ["path.read", false]])
  })

  test("★ but what's blocked stays blocked: deny still throws outright, no 'just ask and it passes'", async () => {
    const gate = new PermissionGate(async () => "once", { rules: [{ deny: ["WebFetch"] }] })
    gate.setMode("confirm")
    await expect(gate.ask({ permission: "webfetch", patterns: ["https://example.com"] })).rejects.toBeInstanceOf(
      PermissionDeniedError,
    )
  })
})

// ───────────────────────────────────────────── auto

describe("auto mode lets the classifier allow", () => {
  test("★ what the rule table would ask about is allowed directly", async () => {
    let asked = 0
    const gate = new PermissionGate(async () => {
      asked++
      return "reject"
    }, { auto: async () => ({ allow: true }) })
    gate.setMode("auto")
    await gate.ask({ permission: "bash", patterns: ["docker run ubuntu"] })
    expect(asked).toBe(0)
  })

  // A deny the user wrote used to be void in auto, the mode where nobody is watching
  test("a deny rule holds in auto as in default, even when the classifier would allow", async () => {
    const gate = new PermissionGate(async () => "once", { auto: async () => ({ allow: true }), rules: [{ deny: ["WebFetch"] }] })
    for (const mode of ["auto", "default"] as const) {
      gate.setMode(mode)
      expect(gate.disabled("webfetch")).toBe(true)
      await expect(gate.ask({ permission: "webfetch", patterns: ["https://example.com"] })).rejects.toBeInstanceOf(PermissionDeniedError)
    }
  })

  test("a classifier allow writes no always — after switching back to default everything is as before", async () => {
    let asked = 0
    const gate = new PermissionGate(async () => {
      asked++
      return "reject"
    }, { auto: async () => ({ allow: true }) })
    gate.setMode("auto")
    await gate.ask({ permission: "bash", patterns: ["docker run ubuntu"] })
    gate.setMode("default")
    await gate.ask({ permission: "bash", patterns: ["docker run ubuntu"] }).catch(() => {})
    expect(asked).toBe(1)
  })
})

// ───────────────────────────────────────────── the same calls in every mode

const ROOT = "/repo"
const bash = (command: string): AskInput => ({ permission: "bash", patterns: [command], metadata: { command, workdir: ROOT, shellPosix: true } })
const edit = (path: string): AskInput => ({ permission: "edit", patterns: [path], metadata: { filePath: `${ROOT}/${path}` } })
const CALLS: Record<string, AskInput> = {
  read: { permission: "read", patterns: ["src/a.ts"] },
  secret: { permission: "read", patterns: [".env"] },
  edit: edit("src/a.ts"),
  ci: edit(".github/workflows/ci.yml"),
  hook: edit(".husky/pre-commit"),
  servers: edit(".alfa/mcp.json"),
  look: bash("ls -la"),
  run: bash("docker run x"),
  touch: bash("touch src/new.ts"),
  mcp: { permission: "mcp", patterns: ["db/query"] },
  notes: { permission: "memory", patterns: ["*"], metadata: { action: "list" } },
  remember: { permission: "memory", patterns: ["*"], metadata: { action: "write" } },
  dispatch: { permission: "task", patterns: ["*"] },
}

/** "run", "ask" (and the user says no) or "refuse" */
async function outcome(input: AskInput, setup: (gate: PermissionGate) => void, options: GateOptions = {}): Promise<string> {
  let asked = 0
  const gate = new PermissionGate(async () => { asked++; return "reject" }, { root: ROOT, ...options })
  setup(gate)
  const ran = await gate.ask(input).then(() => true, () => false)
  return ran ? "run" : asked > 0 ? "ask" : "refuse"
}

const table = async (setup: (gate: PermissionGate) => void, options?: GateOptions) =>
  Object.fromEntries(await Promise.all(Object.entries(CALLS).map(async ([name, input]) => [name, await outcome(input, setup, options)])))

describe("what runs, asks and is refused", () => {
  const loose = { read: "run", secret: "ask", edit: "ask", ci: "ask", hook: "ask", servers: "ask", look: "run", run: "ask", touch: "ask", mcp: "ask", notes: "run", remember: "run", dispatch: "run" }

  test("★ default: what only looks runs, and an edit asks like every other command", async () => {
    expect(await table((gate) => gate.setMode("default"))).toEqual(loose)
  })

  test("★ acceptEdits: edits run too, in the shell as well, but not of what another program runs or trusts later", async () => {
    expect(await table((gate) => gate.setMode("acceptEdits"))).toEqual({ ...loose, edit: "run", touch: "run" })
  })

  test("plan: nothing that changes something runs, and nobody is asked about it", async () => {
    expect(await table((gate) => gate.setMode("plan"))).toEqual({
      read: "run", secret: "ask", edit: "refuse", ci: "refuse", hook: "refuse", servers: "refuse", look: "run", run: "refuse", touch: "refuse", mcp: "refuse", notes: "run", remember: "refuse", dispatch: "run",
    })
  })

  test("bypass: everything", async () => {
    expect(new Set(Object.values(await table((gate) => gate.setMode("bypass"))))).toEqual(new Set(["run"]))
  })

  test("★ dontAsk, and a run without anybody: what default would ask is refused", async () => {
    const refused = Object.fromEntries(Object.entries(loose).map(([name, answer]) => [name, answer === "ask" ? "refuse" : answer]))
    expect(await table((gate) => gate.setMode("default", { dontAsk: true }))).toEqual(refused)
    expect(await table((gate) => gate.setMode("default"), { unattended: true })).toEqual(refused)
    const gate = new PermissionGate(async () => "once", { unattended: true })
    const error = await gate.ask(bash("docker run x")).then(() => undefined, (each: PermissionDeniedError) => each)
    expect(error).toMatchObject({ who: "nobody" })
    expect(error?.message).toContain("nobody can give it in this run")
    // Another mode ends it
    const later = new PermissionGate(async () => "once")
    later.setMode("default", { dontAsk: true })
    later.setMode("default")
    await later.ask(bash("docker run x"))
  })

  test("★ where commands run in PowerShell, a refusal doesn't recommend the command that it refused", async () => {
    const gate = new PermissionGate(async () => "once", { root: ROOT }), command = "git log --oneline -20"
    gate.setMode("plan")
    const refused = await gate.ask({ permission: "bash", patterns: [command], metadata: { command, workdir: ROOT, shellPosix: false } }).then(() => "", (error: Error) => error.message)
    expect(refused).toContain("it has no POSIX shell. Use `read`, `grep` or `glob`.")
    expect(refused).not.toContain("simple commands such as")
  })

  test("★ an approval doesn't reach into plan mode", async () => {
    const gate = new PermissionGate(async () => "always", { root: ROOT, rules: [{ allow: ["Bash(docker run *)", "Edit"] }] })
    await gate.ask(bash("npm install"))
    gate.setMode("plan")
    await expect(gate.ask(bash("npm install"))).rejects.toThrow("plan mode is on")
    // Nor does an allow rule, for what changes something
    await expect(gate.ask(bash("docker run x"))).rejects.toThrow("plan mode is on")
    await expect(gate.ask(edit("src/a.ts"))).rejects.toThrow("plan mode is on")
    // What a server's or an extension's tool changes nobody here can tell
    gate.setHostRules({ allow: ["mcp__db", "mcp__db__*", "x_deploy", "WebFetch"] })
    for (const input of [CALLS["mcp"]!, { permission: "extension", patterns: ["x_deploy"] }]) await expect(gate.ask(input)).rejects.toThrow("plan mode is on")
    await gate.ask({ permission: "webfetch", patterns: ["https://example.com/"] })
    expect(() => gate.checkFile("/repo/src/a.ts", "write")).toThrow("plan mode is on")
  })
})

describe("who can answer", () => {
  const denied = async (input: AskInput, options: GateOptions = {}, answer: AskDecision = "reject") =>
    (await new PermissionGate(async () => answer, options).ask(input).then(() => undefined, (error: Error) => error)) as PermissionDeniedError

  test("the text after a no names the next step for the one who reads it", async () => {
    const main = await denied(bash("docker run x"))
    expect(main).toMatchObject({ who: "user", permission: "bash", pattern: "docker run x" })
    expect(main.message).toContain("ask the user what they want instead")
    const child = await denied({ ...bash("docker run x"), metadata: { ...bash("docker run x").metadata, job: "helper" } })
    expect(child.who).toBe("main")
    expect(child.message).toContain("say in your report what is missing")
    expect(child.message).not.toContain("ask the user")
  })

  test("so does the one after a refusal in plan mode", async () => {
    const text = async (metadata: Record<string, unknown>, options: GateOptions = {}) => {
      const gate = new PermissionGate(async () => "once", options)
      gate.setMode("plan")
      return ((await gate.ask({ ...edit("src/a.ts"), metadata }).then(() => undefined, (error: Error) => error)) as Error).message
    }
    expect(await text({})).toContain("call `exit_plan` with the plan")
    expect(await text({ job: "helper" })).toContain("into your report")
    expect(await text({}, { unattended: true })).toContain("give the plan as your answer")
  })

  test("where nobody answers, the tools that ask aren't shown", () => {
    const alone = new PermissionGate(async () => "once", { unattended: true }), usual = new PermissionGate(async () => "once")
    expect(["ask", "exit_plan", "bash"].map((id) => alone.disabled(id))).toEqual([true, true, false])
    expect(["ask", "exit_plan", "bash"].map((id) => usual.disabled(id))).toEqual([false, false, false])
  })

  test("a no with a comment hands the comment over", async () => {
    const gate = new PermissionGate(async (request) => { throw new PermissionDeniedError(request.permission, request.patterns[0]!, undefined, { comment: "use the test database" }) })
    const error = await gate.ask(bash("docker run x")).then(() => undefined, (each: PermissionDeniedError) => each)
    expect(error?.message).toContain("The user says: use the test database")
    expect(error?.message).toContain("Do not retry it")
  })

  // It was a decision nobody made, and it was reported as one of the user's
  test("a front end that fails is no answer", async () => {
    const gate = new PermissionGate(async () => { throw new Error("the window is gone") })
    await expect(gate.ask(bash("docker run x"))).rejects.toThrow("the window is gone")
  })
})

describe("exit_plan", () => {
  const PLAN = "# Goal\n1. src/a.ts"
  const call = (gate: PermissionGate, plan = PLAN) => ExitPlanTool.execute({ plan }, createToolContext(
    { cwd: ROOT, root: ROOT, sessionID: "s", ask: async () => {}, exitPlan: (text, callID) => gate.exitPlan(text, { callID }), onProgress() {}, onMetadata() {} },
    { messageID: "m", callID: "c1", abortSignal: new AbortController().signal },
  ))

  test("a yes ends plan mode and brings back the mode before it", async () => {
    const seen: PromptRequest[] = []
    const gate = new PermissionGate(async (request) => { seen.push(request); return "once" }, { root: ROOT })
    gate.setMode("acceptEdits")
    gate.setMode("plan")
    expect((await call(gate)).output).toContain("permission mode is now acceptEdits")
    expect(gate.permissionMode).toBe("acceptEdits")
    expect(seen).toMatchObject([{ permission: "exit_plan", cause: "plan", metadata: { plan: PLAN }, callID: "c1", forbidAlways: true }])
    await gate.ask(edit("src/a.ts"))
  })

  test("a mode the front end sets along with its yes stands", async () => {
    const gate: PermissionGate = new PermissionGate(async () => { gate.setMode("auto"); return "once" })
    gate.setMode("plan")
    expect((await call(gate)).output).toContain("permission mode is now auto")
    expect(gate.permissionMode).toBe("auto")
  })

  test("a no keeps plan mode on and hands over what the user said", async () => {
    const plain = new PermissionGate(async () => "reject")
    plain.setMode("plan")
    expect((await call(plain)).output).toContain("Plan mode is still on")
    const gate = new PermissionGate(async (request) => { throw new PermissionDeniedError(request.permission, "", undefined, { comment: "tests first" }) })
    gate.setMode("plan")
    expect((await call(gate)).output).toContain("says: tests first")
    expect(gate.permissionMode).toBe("plan")
  })

  test("outside plan mode it says so and asks nobody; an empty plan is an error", async () => {
    let asked = 0
    const gate = new PermissionGate(async () => { asked++; return "once" })
    expect((await call(gate)).output).toContain("Plan mode is not on")
    gate.setMode("plan")
    await expect(call(gate, "  ")).rejects.toThrow("plan is empty")
    expect(asked).toBe(0)
  })

  test("where nobody can answer, plan mode stays", async () => {
    const gate = new PermissionGate(async () => "once", { unattended: true })
    gate.setMode("plan")
    await expect(call(gate)).rejects.toThrow("nobody can give it in this run")
    expect(gate.permissionMode).toBe("plan")
  })
})
