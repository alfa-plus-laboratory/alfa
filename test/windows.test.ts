/**
 * What only a Windows system can show. The CI job that builds the Windows binary runs this file
 * and the few others that don't need a POSIX system; see .github/workflows/binaries.yml.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { runCheck } from "../src/agent/check.ts"
import { installed, startable } from "../src/env/installed.ts"
import { resolveShell } from "../src/env/shell.ts"
import { canonicalPath, isNetworkPath } from "../src/fs/guard.ts"
import { stdioTransport } from "../src/mcp/transport.ts"
import { isProtectedPath } from "../src/permission/auto/protected.ts"
import { isSecretPath } from "../src/permission/auto/secrets.ts"
import { PermissionGate } from "../src/permission/gate.ts"
import { filePatterns } from "../src/permission/pattern.ts"
import { judge } from "../src/permission/quiet.ts"
import { readShell } from "../src/permission/shell.ts"
import { parseRules, UserRules } from "../src/permission/user-rules.ts"
import { AccessManager } from "../src/security/access.ts"
import { BashTool } from "../src/tool/bash.ts"
import { createToolContext } from "../src/tool/context.ts"

describe.skipIf(process.platform !== "win32")("on Windows", () => {
  let dir = "", root = ""
  beforeAll(() => {
    dir = canonicalPath(mkdtempSync(join(tmpdir(), "alfa-win-"))); root = join(dir, "Project")
    for (const path of [".env", ".npmrc", "src/a.ts", "config/secrets.py", ".git/hooks/pre-push"]) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), "x\n") }
  })
  afterAll(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) } catch { /* a program that was stopped may still hold it */ } })
  /** As Git Bash writes a path, and as its users do */
  const slashes = (path: string) => path.replaceAll("\\", "/"), posix = (path: string) => slashes(path).replace(/^([A-Z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`)

  test("★ a file with secrets is one with backslashes in its path, and with what Windows ignores behind its name", () => {
    for (const path of ["~/.aws/config", "~/.ssh/config", "~/.npmrc", "~/_netrc", "~/AppData/Roaming/GitHub CLI/hosts.yml", ".npmrc", "config\\secrets.py", "sub\\.env", ".npmrc::$DATA", ".env."]) expect([path, isSecretPath(path, root)]).toEqual([path, true])
    for (const path of ["src\\a.ts", "src\\npmrc.ts"]) expect([path, isSecretPath(path, root)]).toEqual([path, false])
    for (const path of [".git\\hooks\\pre-commit", ".git.\\hooks\\pre-commit", ".git::$INDEX_ALLOCATION\\hooks\\pre-commit", ".github\\workflows \\ci.yml"]) expect([path, isProtectedPath(path, root)]).toEqual([path, true])
    expect(isProtectedPath("src\\git\\a.ts", root)).toBe(false)
  })

  test("★ a new file is in the workspace whatever way its folder is written", async () => {
    const access = new AccessManager(root, async () => "reject"), other = join(dir, "PROJECT")
    try {
      expect(await access.authorize(join(other, "src/new.ts"), root, "write")).toBe(join(root, "src/new.ts"))
      expect(filePatterns(join(other, "SRC/new.ts"), join(other, "SRC/new.ts"), { cwd: root, root })[0]).toBe(join("src", "new.ts"))
      // The short name of a folder, where the disk makes such names
      const short = join(root, "GIT~1", "hooks", "new")
      if (existsSync(dirname(short))) expect(filePatterns(short, short, { cwd: root, root })[0]).toBe(join(".git", "hooks", "new"))
    } finally { access.dispose() }
  })

  test("★ a rule names a drive as people write it, and `//**` is on any", () => {
    const [, drive, rest] = /^([A-Z]):\\(.*)$/i.exec(root)!, at = slashes(rest!), verdict = (rule: string, path: string) => new UserRules(parseRules({ deny: [rule] }, root), root).file(path, "read")?.action
    for (const rule of [`//${drive}:/${at}/src/**`, `//${drive!.toLowerCase()}/${at}/src/**`, `${drive}:/${at}/src/**`, `${root}\\src\\**`, `${drive}:\\${rest!.replaceAll("\\", "\\\\")}\\\\src\\\\*.ts`, "//**/src/a.ts", "src\\**"]) {
      expect([rule, verdict(`Read(${rule})`, join(root, "src/a.ts")), verdict(`Read(${rule})`, join(root, ".env"))]).toEqual([rule, "deny", undefined])
    }
    expect(verdict("Read(//z/data/**)", "Z:\\data\\x.txt")).toBe("deny")
    expect(verdict("Read(//**/x.txt)", "Z:\\data\\x.txt")).toBe("deny")
    expect(() => parseRules({ deny: ["Read(\\\\server\\share\\**)"] }, root)).toThrow("folder of another computer")
  })

  test("★ a line names its files the way Git Bash does", () => {
    const quiet = (line: string) => judge(line, root, root).line
    const lines = [`cat ${posix(root)}/src/a.ts`, `cat ${slashes(root)}/src/a.ts`, `cat ${posix(root)}/src/*.ts`, `cat ${slashes(root)}/src/*.ts`, `cd ${posix(root)} && ls`, "ls src | head -5", "grep -rn '// TODO' src"]
    expect(lines.map((line) => [line, quiet(line)])).toEqual(lines.map((line) => [line, "looks"]))
    const others = [`cat ${posix(root)}/.npmrc`, `cat '${root}\\.npmrc'`, "cat .npmrc", "cat /etc/hosts", "cat /usr/share/x"]
    expect(others.map((line) => [line, quiet(line)])).toEqual(others.map((line) => [line, undefined]))
    const denied = (rule: string, line: string) => new UserRules(parseRules({ deny: [rule] }, root), root).decide({ permission: "bash", patterns: [line] }, readShell(line, root, root))?.action
    expect(denied("Read(.env)", `cat ${posix(root)}/.env`)).toBe("deny")
    expect(denied("Edit(src/**)", `rm ${posix(root)}/src/a.ts`)).toBe("deny")
    expect(denied("Read(~/.ssh/**)", `cat ${posix(homedir())}/.ssh/config`)).toBe("deny")
  })

  test("★ nothing touches a folder of another computer before somebody has said yes", async () => {
    // A name that nothing answers to: whoever looks there waits for seconds
    const far = "//alfa-nowhere.invalid/share/x"
    expect([isNetworkPath(far), isNetworkPath(root), isNetworkPath("C:\\x")]).toEqual([true, false, false])
    const asked: string[] = [], began = performance.now()
    for (const line of [`ls ${far}`, `stat ${far}`, `test -f ${far}`, `du -sh '${far.replaceAll("/", "\\")}'`, `grep x --include=${far} src`]) expect([line, judge(line, root, root).line]).toEqual([line, undefined])
    const gate = new PermissionGate(async (request) => { asked.push(request.permission); return "reject" }, { root, rules: [{ deny: ["Read(.env)"] }] })
    const access = new AccessManager(root, gate.put, undefined, () => false, undefined, gate.checkFile.bind(gate))
    await gate.ask({ permission: "bash", patterns: [`cp src/a.ts ${far}`], metadata: { command: `cp src/a.ts ${far}`, workdir: root } }).catch(() => {})
    await access.authorize(far, root, "read").catch(() => {})
    expect(asked).toEqual(["bash", "path.read"])
    expect(performance.now() - began).toBeLessThan(2_000)
  })

  test("★ the project's own npx.cmd is not started for npx, and the installed one is", async () => {
    const bin = join(dir, "bin"), program = (path: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "@echo off\r\necho ran> \"%~dp0ran\"\r\n") }
    program(join(root, "alfa-probe.cmd")); program(join(bin, "alfa-probe.cmd"))
    const ran = () => [join(root, "ran"), join(bin, "ran")].map(existsSync)
    const start = async (command: string, path = `${bin};${process.env["PATH"]}`) => {
      const transport = stdioTransport({ name: "x", command, args: [], env: { PATH: path }, origin: "global", source: "test" }, root)
      await new Promise<void>((resolve) => transport.onClose(() => resolve()))
    }
    await start("alfa-probe")
    expect(ran()).toEqual([false, true])
    rmSync(join(bin, "ran"))
    await start("alfa-probe.cmd")
    expect(ran()).toEqual([false, true])
    expect(() => startable("alfa-probe", root, root)).toThrow("no such program on PATH")
    expect(installed("alfa-probe", root, `${root};${bin}`)?.toLowerCase()).toBe(join(bin, "alfa-probe.cmd").toLowerCase())
  })

  test.skipIf(!resolveShell().posix)("★ a command, a pipe and a stopped one in Git Bash, and what the model is told about them", async () => {
    const text = (BashTool.description as () => string)()
    expect(text).toContain("set -o pipefail")
    expect(text).not.toContain("every part of a pipe")
    const ctx = createToolContext({ cwd: root, root, sessionID: "s", ask: async () => {}, onProgress() {}, onMetadata() {} }, { messageID: "m", callID: "c", abortSignal: new AbortController().signal })
    const run = async (command: string, timeout?: number) => (await BashTool.execute({ command, ...(timeout ? { timeout } : {}) }, ctx)).output
    expect(await run("cat src/a.ts | wc -l")).toMatch(/^\s*1\n\[exit code 0/)
    expect(await run("set -o pipefail; false | cat")).toContain("[exit code 1")
    expect(await run("pwd -W")).toStartWith(slashes(canonicalPath(root)))
    const stopped = await run("sleep 20 | cat", 1)
    expect(stopped).toContain("was stopped (that is the shell; on Windows a program it started may go on)")
  }, 30_000)

  test.skipIf(!resolveShell().posix)("★ a check that takes too long is stopped", async () => {
    expect(await runCheck({ id: "x", command: "sleep 2; echo x > late", extensions: [] }, { root, timeoutMs: 300 })).toMatchObject({ status: "unavailable", reason: "timeout" })
    await Bun.sleep(3_000)
    expect(existsSync(join(root, "late"))).toBe(false)
  }, 15_000)
})
