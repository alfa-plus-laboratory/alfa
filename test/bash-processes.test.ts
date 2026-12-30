/**
 * What bash says about how a command ended, and what happens to processes that outlive it.
 *
 * ★ The sentences are checked against the machine: "stopped" only counts here if the pid is
 *   gone. A model that is told so starts the next server on the same port.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { contextLimits } from "../src/agent/limits.ts"
import type { Shell } from "../src/env/shell.ts"
import { AccessManager } from "../src/security/access.ts"
import { BashTool } from "../src/tool/bash.ts"
import { __resetForTest, get, kill, killAll, list, setJobObserver } from "../src/tool/bash/jobs.ts"
import { cleanOutput } from "../src/tool/bash/output.ts"
import { describePipe, parsePipeStatus, withPipeStatus } from "../src/tool/bash/pipe.ts"
import { scan } from "../src/tool/bash/scan.ts"
import { JobTool } from "../src/tool/job.ts"
import { setMainReach, withReach } from "../src/tool/hint.ts"
import type { ToolContext } from "../src/tool/types.ts"
import { failure, workspace, type Workspace } from "./helpers/tool.ts"

let space: Workspace
beforeEach(() => { space = workspace("bash"); __resetForTest(); setMainReach(undefined) })
afterEach(async () => { await killAll(); __resetForTest(); space.dispose() })

const bash = (command: string, over: object = {}, ctx: Partial<ToolContext> = {}) => BashTool.execute({ command, ...over }, space.ctx(ctx))
const job = async (args: { action: "list" | "output" | "kill"; id?: string; wait?: number }, ctx: Partial<ToolContext> = {}) => (await JobTool.execute(args, space.ctx(ctx))).output
/** The number a command printed for `$!` or `$$` */
const pidIn = (output: string) => Number(/pid=(\d+)/.exec(output)![1])
const alive = (pid: number) => {
  try { process.kill(pid, 0) } catch { return false }
  // Killed but not yet collected by its parent
  return !(existsSync(`/proc/${pid}/stat`) && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")))
}
/** Shell for "until the test says so". A fixed time would be too short on a busy machine */
const UNTIL_GO = "while [ ! -e go ]; do sleep 0.05; done"
const last = (output: string) => output.split("\n").at(-1)!

describe("processes a command leaves behind", () => {
  // The answer was there after a second; the call sat until the timeout because the server
  // held the output, then said "was killed" about a process that went on running
  test("★ `server &` returns when the shell does, and the server becomes a job", async () => {
    const started = Date.now()
    const result = await bash("(while :; do echo tick; sleep 0.2; done) & echo pid=$!")
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(result.metadata).toMatchObject({ exit: 0, timedOut: false, job: list()[0]!.id })
    expect(result.output).toContain(`[A process that this command started is still running. It is now background job ${list()[0]!.id}: read or stop it with \`job\`.]`)
    expect(last(result.output)).toMatch(/^\[exit code 0, \d\.\d s\]$/)

    const pid = pidIn(result.output), { id } = list()[0]!
    expect(alive(pid)).toBe(true)
    // What it prints from now on is the job's
    expect(await job({ action: "output", id, wait: 3 })).toContain("tick")
    expect(await job({ action: "kill", id })).toStartWith(`Stopped ${id}.`)
    expect(alive(pid)).toBe(false)
    expect(get(id)!.status).toBe("exited")
  })

  test("with its output closed it is found all the same", async () => {
    const result = await bash("sleep 20 > /dev/null 2>&1 & echo pid=$!")
    expect(list()).toHaveLength(1)
    expect(await job({ action: "list" })).toContain("running")
    await job({ action: "kill", id: list()[0]!.id })
    expect(alive(pidIn(result.output))).toBe(false)
  })

  test("one that ends within a moment is no job", async () => {
    const result = await bash("(sleep 0.02; echo late) & echo now")
    expect(result.output).toContain("now\nlate")
    expect(list()).toEqual([])
  })

  test("★ a background command whose shell ended goes on as a job until its children end", async () => {
    const result = await bash("sleep 20 & echo pid=$!", { background: true })
    const pid = pidIn(result.output), { id } = list()[0]!
    expect(get(id)!.status).toBe("running")
    expect(await job({ action: "kill", id })).toStartWith(`Stopped ${id}.`)
    expect(alive(pid)).toBe(false)
  })

  test("killAll reaches the ones taken over, so leaving the program leaves nothing", async () => {
    const pid = pidIn((await bash("sleep 20 & echo pid=$!")).output)
    await killAll()
    expect(alive(pid)).toBe(false)
    expect(list().map((one) => one.status)).toEqual(["exited"])
  })

  test("nobody saw how it ended: no exit code is made up, and it doesn't count as failed", async () => {
    await bash(`(${UNTIL_GO}) &`)
    const { id } = list()[0]!
    let ended: { exit?: number | null } | undefined
    setJobObserver((event) => { if (event.kind === "exited") ended = event.job })
    space.write("go", "")
    for (let i = 0; i < 100 && !ended; i++) await Bun.sleep(50)
    expect(ended).toBeDefined()
    expect(ended!.exit).toBeUndefined()
    expect(await job({ action: "list" })).toMatch(new RegExp(`${id} .*exit code unknown`))
  })

  test("a subagent's belongs to the subagent", async () => {
    await bash("sleep 20 &", {}, { owner: "scout" })
    expect(list()[0]!.owner).toBe("scout")
  })
})

describe("the end of a command, in words", () => {
  // `npm test 2>&1 | tail -5` came back as a success, whatever the tests did
  test("★ every part of a pipe has its exit code", async () => {
    const result = await bash("sh -c 'echo FAILED; exit 1' 2>&1 | tail -5")
    expect(result.output).toMatch(/^FAILED\n\[exit codes: sh -c 'echo FAILED; exit 1' 1, tail -5 0; \d\.\d s\]$/)
    expect(result.metadata).toMatchObject({ exit: 0, pipeline: [1, 0] })
  })

  test("a reader that had enough is no failure, and the shell's own exit is not lost", async () => {
    expect(last((await bash("seq 1 100000 | head -1")).output)).toMatch(/^\[exit code 0, /)
    expect((await bash("echo hi | cat; exit 3")).metadata["exit"]).toBe(3)
    expect((await bash("false | cat")).metadata["exit"]).toBe(0)
    expect((await bash("echo a | cat # comment | x")).output).toStartWith("a\n[exit code 0")
    expect((await bash("cat <<EOF | cat\nhello\nEOF")).output).toStartWith("hello\n[exit code 0")
  })

  test("★ a timeout is in seconds, and says that the command was stopped only when it was", async () => {
    const result = await bash("echo pid=$$; sleep 20", { timeout: 1 })
    expect(result.output).toContain("[Timed out after 1 s and was stopped. Above is what it printed so far. If it needs more time, set timeout. If it is a server or a watcher, set background to true.]")
    expect(alive(pidIn(result.output))).toBe(false)
    // The unit was milliseconds: this one ended after 30 of them
    expect((await bash("sleep 0.3; echo done", { timeout: 30 })).output).toStartWith("done")
    expect((await bash("sleep 0.3; echo done", { timeout: 0 })).output).toStartWith("done")
  })

  test("esc stops everything the command started", async () => {
    const abort = new AbortController()
    setTimeout(() => abort.abort(), 400)
    const result = await bash("sleep 20 & echo pid=$!; wait", {}, { abortSignal: abort.signal })
    expect(last(result.output)).toBe("[The user stopped this command. Part of its work may be done.]")
    expect(alive(pidIn(result.output))).toBe(false)
    expect(list()).toEqual([])
  })

  test("killed by a signal, or never started", async () => {
    expect(last((await bash("kill -9 $$")).output)).toMatch(/^\[killed by SIGKILL, /)
    expect(await failure(bash("true", { workdir: "nowhere" }))).toStartWith("Nothing ran: there is no folder nowhere.")
  })

  test("colours, progress bars and backspaces are gone", async () => {
    expect((await bash(`printf '\\033[31mred\\033[0m\\n'; for i in 1 2 3; do printf "\\r$i%%"; done; echo; printf 'ab\\bc\\n'`)).output).toStartWith("red\n3%\nac\n[exit")
    expect(cleanOutput("a\u001b]0;title\u0007b\u001b[2K\r\n")).toBe("ab\n")
    expect(cleanOutput("10%\r20%\r")).toBe("20%")
  })

  test("★ of a long output the end comes back, cut for the window, with the path of the rest", async () => {
    const limits = contextLimits({ context: 32_000, output: 8_000 })
    const result = await bash("seq 1 5000", {}, { limits })
    const [, path] = /^\[Only the last 150 of 5000 lines are here\. Full output saved to: (.+?)\. Search it with grep, or read a part of it\.\]\n4851\n/.exec(result.output)!
    expect(readFileSync(path!, "utf8").split("\n")).toHaveLength(5_001)
    expect(result.metadata).toMatchObject({ truncated: true, outputPath: path! })
  })

  test("what a command may have missed is named when the failure is about signing in", async () => {
    // As on a CI runner: a crowd of names that only look like it stands in front
    const crowd = Array.from({ length: 12 }, (_, at) => `GITHUB_FIXTURE_${at}`)
    for (const name of crowd) process.env[name] = "x"
    process.env["FIXTURE_API_TOKEN"] = "synthetic"
    try {
      expect((await bash("echo 'HTTP 401 Unauthorized'; exit 1")).output).toContain("[Not passed to the command, because they look like secrets: ")
      expect((await bash("echo 'HTTP 401 Unauthorized'; exit 1")).output).toContain("FIXTURE_API_TOKEN")
      expect((await bash('test -n "$FIXTURE_API_TOKEN"')).output).toContain("FIXTURE_API_TOKEN")
      expect((await bash("echo 2 tests failed; exit 1")).output).not.toContain("Not passed")
      expect((await bash("echo unauthorized")).output).not.toContain("Not passed")
    } finally { for (const name of [...crowd, "FIXTURE_API_TOKEN"]) delete process.env[name] }
  })
})

describe("background", () => {
  test("★ it gets the same variables as a command in front", async () => {
    process.env["FIXTURE_BUILD_FLAG"] = "1"
    const access = new AccessManager(space.root, async () => "once", undefined, () => true)
    try {
      expect((await bash("echo flag=$FIXTURE_BUILD_FLAG", {}, { access })).output).toContain("flag=1\n")
      expect((await bash("echo flag=$FIXTURE_BUILD_FLAG; sleep 5", { background: true }, { access })).output).toContain("flag=1\n")
    } finally { delete process.env["FIXTURE_BUILD_FLAG"]; access.dispose() }
  })

  test("started, and how to go on, in the words this model can use", async () => {
    const result = await withReach({ declared: new Set(["bash"]), deferred: new Set(["job"]) }, () => bash("sleep 20", { background: true }))
    expect(result.output).toBe("Started background job sleep. Read its output with `job` in more_tools, action output, id sleep, wait 10. Stop it with action kill when you no longer need it.")
  })

  test("a job's output is cut like that of a command, and its whole log is a file", async () => {
    const limits = contextLimits({ context: 32_000, output: 8_000 })
    await bash(`${UNTIL_GO}; seq 1 5000 > all; cat all; sleep 20`, { background: true }, { limits })
    const { id } = list()[0]!
    space.write("go", "")
    // Until it has printed all of it, so that one read gets everything
    for (let i = 0; i < 100 && !readFileSync(get(id)!.outputPath!, "utf8").endsWith("\n5000\n"); i++) await Bun.sleep(50)
    const output = await job({ action: "output", id }, { limits })
    expect(output).toMatch(/\[Only the last 150 of 5000 lines are here\. Full output saved to: .+\.log\. Search it with grep/)
    expect(await job({ action: "output", id }, { limits })).toContain("(nothing new; still running)")
  })

  test("a name that is nobody's: the ones there are", async () => {
    await bash("sleep 20", { background: true })
    expect(await failure(job({ action: "output", id: "dev" }))).toBe('There is no job "dev". You have: sleep.')
    expect(await failure(kill("dev"))).toContain('There is no job "dev"')
  })
})

describe("asking the shell about a pipe", () => {
  const shell = (label: string, detached = true) => ({ label, detached, posix: true }) as Shell
  const asked = (command: string, label = "bash") => withPipeStatus(command, scan(command).segments, shell(label))

  test("only where there is a pipe, a shell that knows, and nothing the line could fall into", () => {
    expect(asked("a | b")).toStartWith("a | b\n__alfa=($? \"${PIPESTATUS[@]}\")")
    expect(asked("a | b", "zsh")).toContain("$pipestatus")
    for (const command of ["a && b", "a || b", "echo 'x | y'", "cat <<E | b\nx\nE", "a | b \\"]) expect([command, asked(command)]).toEqual([command, undefined])
    expect(asked("a | b", "dash")).toBeUndefined()
    expect(withPipeStatus("a | b", scan("a | b").segments, shell("bash", false))).toBeUndefined()
  })

  test("the names stand with the codes unless two pipes could be meant", () => {
    const line = (command: string, codes: number[]) => describePipe(codes, command, scan(command).segments)
    expect(line("npm test 2>&1 | tail -5", [1, 0])).toBe("npm test 1, tail -5 0")
    expect(line("cd x && make | tee log | tail", [2, 0, 0])).toBe("make 2, tee log 0, tail 0")
    expect(line("a | b; c | d", [1, 0])).toBe("1, 0")
    expect(line("a | head", [141, 0])).toBeUndefined()
    expect(parsePipeStatus("0 1 0\n")).toEqual([1, 0])
    expect(parsePipeStatus("")).toEqual([])
  })
})
