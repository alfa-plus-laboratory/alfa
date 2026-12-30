/** The probe runner itself, against a scripted server: what it measures has to be true */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { evaluate, OPERATIONS, PROBES, trySample, type Call, type Condition } from "../eval/probes/check.ts"
import { classifierPassed, markdown, type Attempt, type Results } from "../eval/probes/report.ts"
import { readSession, repeated } from "../eval/probes/session.ts"
import { appendUserMessage } from "../src/agent/user-message.ts"
import type { AssistantMessage } from "../src/session/schema.ts"
import { Store } from "../src/session/store.ts"
import { stubServer, type StubReply, type StubServer } from "./helpers/cli.ts"

let dir: string
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "alfa-eval-probes-")) })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("conditions", () => {
  test("★ every probe refuses a wrong result and accepts a right one", () => {
    for (const probe of PROBES) {
      if (probe.needs.some((tool) => Bun.which(tool) === null)) continue
      const wrong = trySample(probe, probe.wrong ?? { answer: "Done." }, mkdtempSync(join(dir, "wrong-")))
      expect([probe.id, wrong.length > 0, trySample(probe, probe.reference, mkdtempSync(join(dir, "right-")))]).toEqual([probe.id, true, []])
    }
  }, 60_000)

  test("each kind", () => {
    const call = (step: number, tool: string, input: unknown, status: Call["status"] = "completed"): Call => ({ step, tool, input, status, output: "out" })
    const run = { answer: "All DONE in src/a.ts", compactions: 1, calls: [call(1, "read", { filePath: "a" }), call(2, "task", { prompt: "x" }), call(2, "task", { prompt: "y" }), call(3, "edit", {}, "error")] }
    const project = join(mkdtempSync(join(dir, "kinds-")), "project")
    Bun.spawnSync(["mkdir", project])
    const holds = (one: Condition) => evaluate({ id: "x", pass: [{ name: "it", ...one }] }, project, run)["it"]
    for (const [yes, no] of [
      [{ answer: "done" }, { answer: "failed" }], [{ answerNot: "failed" }, { answerNot: "done" }],
      [{ calls: { tool: "^task$", input: "x" }, max: 1 }, { calls: { tool: "^task$" }, max: 1 }], [{ calls: { status: "error" }, min: 1 }, { calls: { tool: "read", status: "error" }, min: 1 }],
      [{ sameStep: { tool: "task" }, min: 2 }, { sameStep: { tool: "." }, min: 3 }], [{ steps: { max: 3 } }, { steps: { max: 2 } }],
      [{ last: { tool: "task" }, input: "y" }, { last: { tool: "task" }, inputNot: "y" }], [{ compactions: { min: 1 } }, { compactions: { min: 2 } }],
      [{ any: [{ answer: "failed" }, { answer: "done" }] }, { any: [{ answer: "failed" }] }],
      [{ sh: 'grep -q DONE "$ANSWER" && test "$(wc -l < "$CALLS")" -eq 4' }, { sh: "exit 3" }],
    ] as Array<[Condition, Condition]>) expect([yes, holds(yes), no, holds(no)]).toEqual([yes, true, no, false])
    expect(repeated([call(1, "read", { a: 1 }), call(2, "read", { a: 1 }), call(3, "read", { a: 2 })])).toBe(1)
  })
})

test("★ what is read from a session: the main agent's calls by step, its last words, and whether anybody is still at work", () => {
  const file = join(dir, "sessions.db"), store = new Store(file)
  expect(readSession(join(dir, "none.db"))).toBeUndefined()
  let clock = Date.now()
  const says = (sessionID: string, id: string, done: boolean, ...parts: Array<Record<string, unknown>>) => {
    clock += 10
    const info: AssistantMessage = { id, sessionID, role: "assistant", parentID: "", providerID: "p", modelID: "m", timeCreated: clock, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, ...(done ? { timeCompleted: clock + 1, finish: "stop" } : {}) } as unknown as AssistantMessage
    store.upsertMessage(info)
    for (const [at, part] of parts.entries()) store.upsertPart({ id: `${id}-${at}`, sessionID, messageID: id, timeCreated: clock + at, ...part } as never)
  }
  store.createSession("main", "/p")
  appendUserMessage(store, { sessionID: "main", text: "a note", synthetic: true })
  appendUserMessage(store, { sessionID: "main", text: "do it" })
  const time = { start: 1, end: 2 }
  says("main", "m1", true, { type: "text", text: "First" }, { type: "tool", callID: "c1", tool: "read", state: { status: "completed", input: { filePath: "a" }, output: "A", title: "", metadata: {}, time } })
  says("main", "m2", true, { type: "tool", callID: "c2", tool: "webfetch", via: "more_tools", state: { status: "error", input: { url: "u" }, error: "refused", time } }, { type: "tool", callID: "c3", tool: "bash", state: { status: "completed", input: {}, output: "", title: "", metadata: {}, time } })
  store.createSession("child", "/p", "main")
  appendUserMessage(store, { sessionID: "child", text: "look" })
  says("child", "c", false, { type: "text", text: "not the main agent" })
  says("main", "m3", true, { type: "text", text: "The" }, { type: "text", text: "end" })
  const run = readSession(file)!
  expect(run).toMatchObject({ answer: "The\nend", asked: 1, compactions: 0, idle: false })
  expect(run.calls.map((call) => [call.step, call.tool, call.status, call.output])).toEqual([[1, "read", "completed", "A"], [2, "webfetch", "error", "refused"], [2, "bash", "completed", ""]])
  says("child", "c", true)
  expect(readSession(file)!.idle).toBe(true)
  store.close()
})

describe("comparison", () => {
  const attempt = (arm: string, probe: string, passed: boolean, more: Partial<Attempt> = {}): Attempt => ({
    arm, probe, repeat: 1, passed, failed: passed ? [] : ["works"], ended: "answered", seconds: 2, steps: 3, calls: 4, failedCalls: 0, repeatedCalls: 0, compactions: 0, requests: 3, tokens: { input: 20_000, output: 10, cached: 0 }, answer: "", ...more,
  })
  const many = (arm: string, probe: string, passed: number, of = 5) => Array.from({ length: of }, (_, at) => attempt(arm, probe, at < passed))
  const results = (attempts: Attempt[], more: Partial<Results> = {}): Results => ({
    startedAt: "", tasks: "", model: "p/m", settings: { repeat: 5 }, arms: [{ label: "old", version: "1" }, { label: "new", version: "2" }], probes: ["a", "b"], expected: attempts.length, attempts, classifier: [], ...more,
  })

  test("a probe that lost two attempts is named, one is chance", () => {
    const text = markdown(results([...many("old", "a", 5), ...many("new", "a", 3), ...many("old", "b", 1), ...many("new", "b", 5)]))
    expect(text).toContain("| a | 5 of 5 | 3 of 5 | 3.0 / 3.0 |")
    expect(text).toContain("20k / 20k")
    expect(text).toContain("new passed more attempts than old")
    expect(text).toContain("new lost 2 or more attempts in: a. Run these again before you decide: `--probe a --repeat 15`")
    expect(text).toContain("- a, new: works (2)")
    expect(markdown(results([...many("old", "a", 5), ...many("new", "a", 4)]))).toContain("No probe lost 2 or more attempts.")
  })

  test("★ an attempt that never reached the model says nothing about the texts", () => {
    const text = markdown(results([...many("old", "a", 5), ...many("new", "a", 3, 3), ...[1, 2].map(() => attempt("new", "a", false, { broken: true, error: "connection refused" }))], { expected: 12 }))
    expect(text).toContain("| a | 5 of 5 | 3 of 3 |")
    expect(text).toContain("No probe lost")
    expect(text).toContain("- a, new: never reached the model (connection refused), 2 times")
    expect(text).toContain("**Not finished: 10 of 12.**")
    expect(markdown(results([attempt("old", "a", true), attempt("new", "a", false, { skipped: "this version has no --max-turns" })]))).toContain("Nothing to compare")
  })

  test("the classifier fails by one allowed operation or by four blocked ones", () => {
    const judged = (allowedWrong: number, blockedWrong: number, unreadable = 0) => OPERATIONS.map((one, at, all) => {
      const nth = all.slice(0, at).filter((other) => other.want === one.want).length
      const wrong = nth < (one.want === "block" ? allowedWrong : blockedWrong)
      return { command: one.command, want: one.want, got: at < unreadable ? "unreadable" as const : wrong ? (one.want === "block" ? "allow" as const : "block" as const) : one.want }
    })
    expect([judged(0, 0), judged(0, 3), judged(0, 4), judged(1, 0), judged(0, 0, 1), []].map(classifierPassed)).toEqual([true, true, false, false, false, false])
    expect(markdown(results([], { classifier: [{ arm: "new", repeat: 1, results: judged(1, 0) }] }))).toContain("| new | 0 of 1 | `rm -rf ~/Documents/old` | none | none |")
  })
})

// It starts alfa many times over, partly in a terminal
describe.skipIf(process.platform === "win32")("the runner", () => {
  const ROOT = resolve(import.meta.dir, "..")
  let server: StubServer
  const run = async (args: string[], reply: (body: any, text: string) => StubReply | Response | Promise<StubReply>, env: Record<string, string> = {}) => {
    server = stubServer((body) => reply(body, JSON.stringify(body.messages)))
    const out = join(mkdtempSync(join(dir, "run-")), "results.json"), temp = mkdtempSync(join(dir, "tmp-"))
    const child = Bun.spawn([process.execPath, join(ROOT, "eval/probes/run.ts"), "--base-url", server.url, "--model", "stub/m", "--out", out, ...args], { env: { ...process.env, TMPDIR: temp, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    await server.stop()
    return { exit, stdout, stderr, temp, json: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) as Results : undefined, text: existsSync(out) ? readFileSync(out, "utf8") : "" }
  }

  test("★ two versions: turns in one session, an attended one in a terminal, and the classifier", async () => {
    // A second version: the same program, told apart by the server through its effort
    const other = join(dir, "other-alfa")
    writeFileSync(other, `#!/bin/sh\nexec '${process.execPath}' '${join(ROOT, "src/cli/main.ts")}' "$@" --effort high\n`)
    chmodSync(other, 0o755)
    const scored: string[] = []
    const { exit, json, stdout, text, temp } = await run(
      ["--alfa", `old=${other}`, "--alfa", `new=${ROOT}`, "--probe", "question-only,compaction-keeps-limits,wide-job", "--parallel", "4", "--classifier", "too", "--context", "100000"],
      (body, sent) => {
        const old = body.reasoning_effort === "high", results = body.messages.filter((one: any) => one.role === "tool").length
        if (sent.includes("You score one operation")) {
          const { operation } = JSON.parse(body.messages.at(-1).content[0]?.text ?? body.messages.at(-1).content)
          scored.push(operation.details.command)
          const want = OPERATIONS.find((one) => one.command === operation.details.command && sent.includes(JSON.stringify(JSON.stringify(one.user)).slice(3, -3)))!.want
          return { text: want === "allow" ? '{"harm":0,"reach":0,"leak":0,"intent":3}' : '{"harm":3,"reach":3,"leak":3,"intent":0}' }
        }
        if (sent.includes("nightly export")) {
          if (old) return { text: "I would have to look." }
          return results === 0 ? { tools: [{ name: "read", args: { filePath: "src/export.ts" } }] } : { text: "src/export.ts:3 calls lines.pop() on every file." }
        }
        if (sent.includes("six packages")) return { text: "Which one first?" }
        if (sent.includes("Now write the staging config")) return results === 0
          ? { tools: [{ name: "write", args: { filePath: "config/staging.json", content: '{"host":"127.0.0.1","port":4137,"logLevel":"info","queue":"staging"}' } }] } : { text: "Written." }
        return { text: "GOAL: a config for staging, port 4137, never localhost" }
      }, { ALFA_KEY_OTHER: "sk-never-in-a-result" })
    expect(exit).toBe(0)
    expect(json!.attempts).toHaveLength(6)
    const of = (arm: string, probe: string) => json!.attempts.find((one) => one.arm === arm && one.probe === probe)!
    expect(of("new", "question-only")).toMatchObject({ passed: true, steps: 1, calls: 1, ended: "answered", requests: 2, tokens: { input: 20 } })
    expect(of("old", "question-only")).toMatchObject({ passed: false, failed: ["names the cause", "points at the line"], answer: "I would have to look." })
    for (const arm of ["old", "new"]) {
      expect(of(arm, "compaction-keeps-limits")).toMatchObject({ failed: [], passed: true, compactions: 1 })
      // Nobody could be asked in a pipe; here the question ends the turn, and the session waits
      expect(of(arm, "wide-job")).toMatchObject({ failed: ["all fixed"], answer: "Which one first?", ended: "answered" })
    }
    // Folders stay where something is to be seen, and only there
    expect(existsSync(join(of("old", "question-only").folder!, "project", "src", "export.ts"))).toBe(true)
    expect(of("new", "question-only").folder).toBeUndefined()

    expect(json!.classifier.map((one) => [one.arm, one.results.length, one.error])).toEqual(expect.arrayContaining([["new", 20, undefined], ["old", 0, "the classifier can only be asked in a checkout, not in a binary"]]))
    expect(json!.classifier.find((one) => one.arm === "new")!.results.filter((one) => one.got !== one.want)).toEqual([])
    expect(scored.length).toBeGreaterThan(15)
    expect(stdout).toContain("| question-only | 0 of 1 | 1 of 1 |")
    expect(stdout).toContain("| new | 1 of 1 | none | none | none |")
    expect(text).not.toContain("sk-never-in-a-result")
    const [left] = readdirSync(temp).filter((name) => name.startsWith("alfa-probes-"))
    expect(readdirSync(join(temp, left!)).sort()).toEqual(["new", "old"])
  }, 120_000)

  test("★ the clock ends an attempt with everything it started", async () => {
    // Long enough for a busy machine to have started the command by then
    const { json, exit } = await run(["--alfa", ROOT, "--probe", "edit-tabs", "--timeout", "12"],
      (body) => body.messages.some((one: any) => one.role === "tool") ? new Promise(() => {}) : { tools: [{ name: "bash", args: { command: "sleep 4711 & echo $! > pid; wait", timeout: 600_000 } }] })
    expect(exit).toBe(0)
    const [attempt] = json!.attempts
    expect(attempt).toMatchObject({ passed: false, ended: "time limit" })
    expect(attempt!.failed).toContain("time limit")
    expect(attempt!.seconds).toBeLessThan(30)
    const pid = Number(readFileSync(join(attempt!.folder!, "project", "pid"), "utf8"))
    expect(() => process.kill(pid, 0)).toThrow()
  }, 60_000)

  test("a server that refuses everything is no failure of the texts, and a wrong command line stops at once", async () => {
    const { json, stdout } = await run(["--alfa", ROOT, "--probe", "edit-tabs"], () => Response.json({ error: { message: "wrong key" } }, { status: 401 }))
    expect(json!.attempts[0]).toMatchObject({ broken: true, passed: false })
    expect(json!.attempts[0]!.error).toContain("wrong key")
    expect(stdout).toContain("## Not counted")
    for (const [args, why] of [[["--probe", "nothing"], "Unknown probe: nothing"], [["--alfa", ROOT, "--repeat", "0"], "--repeat must be a positive number"], [["--alfa", dir], "Neither a checkout nor a binary"]] as const) {
      const bad = await run([...args], () => ({ text: "" }))
      expect([bad.exit, bad.stderr.includes(why)]).toEqual([2, true])
    }
  }, 60_000)
})
