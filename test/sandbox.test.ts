/**
 * An arbitrary script stepping out of bounds must be stopped by the kernel; testing only
 * the command-string scan is not enough.
 */
import { afterAll, beforeAll, describe, test, expect } from "bun:test"
import { existsSync, mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { AccessManager } from "../src/security/access.ts"
import { sandboxShell, sandboxBackend, effectiveGrants, bubblewrapMounts, sandboxBlocked, protectedMounts, seatbeltProfile } from "../src/security/sandbox.ts"
import { shellFor } from "../src/security/shell.ts"
import { resolveShell } from "../src/env/shell.ts"
import { decides } from "./helpers/seatbelt.ts"
test.skipIf(sandboxBackend(tmpdir()) === "unavailable")("the kernel blocks a script going out of bounds; granted, access works; revoked, new processes are denied again", () => {
  const dir = mkdtempSync(join(tmpdir(), "alfa-sandbox-")), root = join(dir, "repo"), other = join(dir, "other")
  mkdirSync(root); mkdirSync(other)
  writeFileSync(join(other, "value"), "outside")
  const access = new AccessManager(root, async () => "reject")
  access.sandboxEnabled = true
  const execute = (command: string) => {
    const shell = sandboxShell(resolveShell(), access)
    return spawnSync(shell.file, shell.argsFor(command), { cwd: root, encoding: "utf8" })
  }
  try {
    expect(execute(`cat '${other}/value'`).status).not.toBe(0)
    access.add(other, "read")
    const read = execute(`cat '${other}/value'`)
    expect(read.stderr).toBe("")
    expect(read.stdout).toBe("outside")
    expect(execute(`echo changed > '${other}/value'`).status).not.toBe(0)
    access.add(other, "write")
    expect(execute(`echo changed > '${other}/value'`).status).toBe(0)
    expect(readFileSync(join(other, "value"), "utf8")).toBe("changed\n")
    access.revoke(other)
    expect(execute(`cat '${other}/value'`).status).not.toBe(0)
  } finally { access.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test("a repeated cwd must not downgrade write access; nested grants mount the parent first", () => {
  const grants = effectiveGrants([
    {path:"/tmp/example/child",mode:"write",directory:true,persistent:false},
    {path:"/tmp/example",mode:"read",directory:true,persistent:false},
    {path:"/tmp/example/child",mode:"read",directory:true,persistent:false},
  ])
  expect(grants.map(g => g.mode)).toEqual(["read","write"])
})

test.skipIf(sandboxBackend(tmpdir()) === "unavailable")("exact-file shell grants exclude siblings and revoke writes while scratch remains usable", () => {
  const dir = mkdtempSync(join(tmpdir(), "alfa-sandbox-file-")), root = join(dir, "repo"), other = join(dir, "other")
  mkdirSync(root); mkdirSync(other)
  const value = join(other, "value"), sibling = join(other, "sibling"), secret = join(root, ".env")
  writeFileSync(value, "outside"); writeFileSync(sibling, "sibling"); writeFileSync(secret, "fixture-secret")
  const access = new AccessManager(root, async () => "reject")
  access.sandboxEnabled = true
  const execute = (command: string) => {
    const shell = sandboxShell(resolveShell(), access)
    return spawnSync(shell.file, shell.argsFor(command), { cwd: root, env: { ...process.env, ...shell.env }, encoding: "utf8" })
  }
  try {
    access.add(value, "write", false, false)
    expect(execute(`echo changed > '${value}'`).status).toBe(0)
    expect(readFileSync(value, "utf8")).toBe("changed\n")
    expect(execute(`cat '${sibling}'`).status).not.toBe(0)
    expect(execute(`cat '${secret}'`).stdout).not.toContain("fixture-secret")
    expect(execute('printf scratch > "$TMPDIR/result"').status).toBe(0)
    expect(readFileSync(join(access.scratch(), "result"), "utf8")).toBe("scratch")
    access.revoke(value)
    expect(execute(`echo revoked > '${value}'`).status).not.toBe(0)
    expect(readFileSync(value, "utf8")).toBe("changed\n")
    expect(execute('cat "$TMPDIR/result"').stdout).toBe("scratch")
  } finally { access.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test("explicitly disabled returns the host shell; re-enabling reapplies file isolation", () => {
  const dir = mkdtempSync(join(tmpdir(), "alfa-sandbox-mode-")), root = join(dir, "repo"), outside = join(dir, "outside")
  mkdirSync(root); writeFileSync(outside, "host-only")
  const access = new AccessManager(root, async () => "reject"), shell = resolveShell()
  access.sandboxEnabled = true
  try {
    access.sandboxEnabled = false
    const host = sandboxShell(shell, access)
    expect(host.file).toBe(shell.file)
    expect(spawnSync(host.file, host.argsFor(`cat '${outside}'`), { cwd: root, encoding: "utf8" }).stdout).toBe("host-only")
    access.sandboxEnabled = true
    if (sandboxBackend(root) === "unavailable") expect(() => sandboxShell(shell, access)).toThrow("unavailable")
    else {
      const isolated = sandboxShell(shell, access)
      expect(spawnSync(isolated.file, isolated.argsFor(`cat '${outside}'`), { cwd: root }).status).not.toBe(0)
    }
  } finally { access.dispose(); rmSync(dir, { recursive: true, force: true }) }
})


/**
 * ★ On Ubuntu 23.10+ bwrap is often installed but refused a user namespace. Checking only
 *   for the binary made the sandbox look on while every command failed, and made the
 *   kernel tests above "pass" because nothing could run at all. Runs only where that is
 *   the situation (CI's Ubuntu runner before it lifts the restriction).
 */
test.skipIf(!(process.platform === "linux" && Bun.which("bwrap") && sandboxBlocked(tmpdir())))("an installed but blocked bubblewrap is unavailable, and the error says why", () => {
  expect(sandboxBackend(tmpdir())).toBe("unavailable")
  const dir = mkdtempSync(join(tmpdir(), "alfa-sandbox-blocked-"))
  const access = new AccessManager(dir, async () => "reject")
  access.sandboxEnabled = true
  try {
    expect(() => sandboxShell(resolveShell(), access)).toThrow("cannot create a user namespace")
  } finally { access.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test("new access managers leave the experimental shell sandbox off until explicitly enabled", () => {
  const dir = mkdtempSync(join(tmpdir(), "alfa-sandbox-default-"))
  const access = new AccessManager(dir, async () => "reject")
  try {
    expect(access.sandboxEnabled).toBe(false)
    expect(access.sandboxActive).toBe(false)
    const shell = resolveShell()
    expect(sandboxShell(shell, access).file).toBe(shell.file)
    access.sandboxEnabled = true
    expect(access.sandboxActive).toBe(true)
  } finally { access.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

/** A repository with a hook, settings and secrets, as a write grant */
function repository() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-sandbox-repo-")))
  const root = join(dir, "repo")
  mkdirSync(join(root, ".git"), { recursive: true }); mkdirSync(join(root, ".alfa"))
  writeFileSync(join(root, ".git", "config"), "[core]\n"); writeFileSync(join(root, ".alfa", "mcp.json"), "{}")
  const grant = { path: root, mode: "write" as const, directory: true, persistent: false }
  return { dir, root, grant, done: () => rmSync(dir, { recursive: true, force: true }) }
}

/** The mounts as [kind, target], in the order in which they are laid on top of each other */
function mounts(args: string[]): Array<[string, string]> {
  const out: Array<[string, string]> = []
  for (let i = 0; i < args.length; i += args[i] === "--tmpfs" ? 2 : 3) out.push([args[i] === "--ro-bind" && args[i + 1] === "/dev/null" ? "hidden" : args[i]!, args[i] === "--tmpfs" ? args[i + 1]! : args[i + 2]!])
  return out
}

test.skipIf(process.platform === "win32")("hooks, git settings and .alfa are read-only inside a writable workspace, unless granted by name", () => {
  const { dir, root, grant, done } = repository()
  try {
    const list = mounts(bubblewrapMounts([grant])), at = (kind: string, path: string) => list.findIndex(([one, target]) => one === kind && target === path)
    const workspace = at("--bind", root)
    expect(workspace).toBeGreaterThan(-1)
    // git makes the directory itself; without it here there would be nothing to cover
    expect(existsSync(join(root, ".git", "hooks"))).toBe(true)
    for (const path of [".git/hooks", ".git/config", ".alfa"]) expect(at("--ro-bind", join(root, path))).toBeGreaterThan(workspace)
    const hooks = { ...grant, path: join(root, ".git", "hooks") }
    const opened = mounts(bubblewrapMounts([grant], [hooks]))
    expect(opened.findLastIndex(([, target]) => target === hooks.path)).toBe(opened.findIndex(([kind, target]) => kind === "--bind" && target === hooks.path))
    // Granting the workspace again is no grant for what is protected in it
    expect(mounts(bubblewrapMounts([grant], [grant])).filter(([kind]) => kind === "--bind")).toHaveLength(1)

    const profile = seatbeltProfile([grant]), denied = profile.split("\n").find((line) => line.startsWith("(deny file-write*")) ?? ""
    for (const path of [".git/hooks", ".git/config", ".alfa"]) expect(denied).toContain(JSON.stringify(join(root, path)))
    expect(profile.indexOf(denied)).toBeGreaterThan(profile.indexOf("(allow file-write*"))
  } finally { done(); rmSync(dir, { recursive: true, force: true }) }
})

test("secrets are covered after everything else, templates stay readable, dependencies are not searched", () => {
  const { root, grant, done } = repository()
  try {
    for (const name of [".env", ".env.local", ".env.example", "server.pem"]) writeFileSync(join(root, name), "x")
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true }); writeFileSync(join(root, "node_modules", "pkg", "test.pem"), "x")
    writeFileSync(join(root, "settings"), "x"); symlinkSync("settings", join(root, ".env.production"))
    const names = protectedMounts([grant]).filter((path) => path.startsWith(root)).map((path) => path.slice(root.length + 1))
    // The link itself can't be covered, the file behind it can
    expect(names.toSorted()).toEqual([".env", ".env.local", "server.pem", "settings"])
    const list = mounts(bubblewrapMounts([grant]))
    expect(list.findIndex(([kind]) => kind === "hidden")).toBeGreaterThan(list.findLastIndex(([kind]) => kind !== "hidden" && kind !== "--tmpfs"))
  } finally { done() }
})

test.skipIf(process.platform === "win32")("★ Seatbelt closes names like server.pem where the user's files are, and not the certificates of the system", () => {
  const { dir, root, grant, done } = repository(), fresh = join(dir, "fresh")
  mkdirSync(fresh)
  try {
    const says = decides(seatbeltProfile([grant])), at = (operation: string, paths: string[]) => Object.fromEntries(paths.map((path) => [path, says(operation, path.startsWith("/") ? path : join(root, path))]))
    const all = (paths: string[], said: "allow" | "deny") => Object.fromEntries(paths.map((path) => [path, said]))
    const secret = [".env", ".env.local", "server.pem", "sub/id.key", ".ssh/config", "sub/.aws/credentials", ".npmrc"], brought = ["node_modules/x/ca.pem", ".venv/lib/python3.12/site-packages/certifi/cacert.pem"]
    for (const operation of ["file-read-data", "file-write-data"]) {
      expect(at(operation, secret)).toEqual(all(secret, "deny"))
      expect(at(operation, ["src/a.ts", ".env.example", ...brought])).toEqual(all(["src/a.ts", ".env.example", ...brought], "allow"))
    }
    // What the commands put into their own temporary folder is theirs: pip unpacks its certificates to it
    const own = join(root, "..", "own"), inOwn = decides(seatbeltProfile([grant, { ...grant, path: own }], [], root, own))
    expect(["file-read-data", "file-write-data"].flatMap((operation) => [inOwn(operation, join(own, "tmp1cacert.pem")), inOwn(operation, join(root, "server.pem"))])).toEqual(["allow", "deny", "allow", "deny"])
    // The folder has to be there for the profile to name it; /usr is on every system, and Homebrew keeps its certificates below it on Intel
    const system = ["/usr/local/etc/openssl@3/cert.pem", ...(existsSync("/etc/ssl") ? [`${realpathSync("/etc/ssl")}/cert.pem`] : [])]
    expect(at("file-read-data", system)).toEqual(all(system, "allow"))
    expect(at("file-write-data", system)).toEqual(all(system, "deny"))
    // The shells open these by themselves. Another terminal is where the user types
    const devices = ["/dev/null", "/dev/stderr", "/dev/fd/2", "/dev/fd/63", "/dev/ptmx"]
    expect(at("file-write-data", devices)).toEqual(all(devices, "allow"))
    expect(says("file-write-data", "/dev/ttys003")).toBe("deny")
    expect(says("pseudo-tty", "")).toBe("allow")
    const cache = "/private/var/folders/q5/x0000gn/T/xcrun_db"
    expect([says("file-read-data", cache), says("file-write-data", cache)]).toEqual(["allow", "deny"])
    // As with bubblewrap: `git init` makes them, and from the next command on they are closed
    const inFresh = decides(seatbeltProfile([{ ...grant, path: fresh }]))
    expect([says("file-write-data", join(root, ".git/config")), inFresh("file-write-data", join(fresh, ".git/config")), inFresh("file-write-data", join(fresh, ".alfa/mcp.json"))]).toEqual(["deny", "allow", "deny"])
  } finally { done() }
})

test("★ zsh keeps the text of a here-document in the sandbox's own folder", () => {
  const { dir, root, done } = repository(), access = new AccessManager(root, async () => "reject")
  try {
    expect(shellFor({ cwd: root, root, harmless: false }, access).shell.env["TMPPREFIX"]).toBe(join(access.scratch(), "zsh"))
  } finally { access.dispose(); done(); rmSync(dir, { recursive: true, force: true }) }
})

/** With one sign it doesn't know macOS refuses the whole profile. Then the tests that need a working one would only skip themselves */
test.skipIf(process.platform !== "darwin")("★ macOS takes the profile", () => {
  expect(sandboxBlocked(tmpdir())).toBeUndefined()
})

/** For each of these macOS or a program answered "Operation not permitted" where Linux sees nothing at all */
describe.skipIf(sandboxBackend(tmpdir()) !== "seatbelt")("inside Seatbelt", () => {
  const before = process.env["HOME"]
  let dir = "", root = "", home = "", access: AccessManager
  beforeAll(() => {
    ({ dir, root } = repository())
    access = new AccessManager(root, async () => "reject")
    access.sandboxEnabled = true
    process.env["HOME"] = home = join(dir, "home")
    mkdirSync(home)
    writeFileSync(join(home, ".gitconfig"), "[include]\n\tpath = ~/work.inc\n[core]\n\texcludesfile = ~/ignored\n"); writeFileSync(join(home, "work.inc"), "[user]\n\tname = included\n"); writeFileSync(join(home, "ignored"), "x\n")
  })
  afterAll(() => { process.env["HOME"] = before; access.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const run = (command: string, file?: string) => {
    const shell = sandboxShell(file ? resolveShell({ platform: "darwin", env: { SHELL: file } }) : resolveShell(), access)
    const { status, stdout, stderr } = spawnSync(shell.file, shell.argsFor(command), { cwd: root, env: { PATH: process.env["PATH"]!, HOME: home, ...shell.env }, encoding: "utf8", timeout: 60_000 })
    return { status, stdout, stderr }
  }
  const fine = { status: 0, stderr: "" }

  test("★ here-documents, in both shells", () => {
    for (const shell of ["/bin/zsh", "/bin/bash"]) expect([shell, run("cat <<EOF\none\nEOF\ncat <<< two", shell)]).toEqual([shell, { ...fine, stdout: "one\ntwo\n" }])
  })

  test("★ the git of the system, with a ~/.gitconfig that includes another file", () => {
    expect(run("/usr/bin/git config user.name")).toMatchObject({ status: 0, stdout: "included\n" })
    expect(run("mkdir new && cd new && /usr/bin/git init -q && touch x y && /usr/bin/git status --short")).toMatchObject({ status: 0, stdout: "?? y\n" })
    // What isn't one of git's own files stays closed
    writeFileSync(join(home, "other"), "x")
    expect(run(`cat '${join(home, "other")}'`).status).not.toBe(0)
  })

  test("★ the system's certificates, and an environment for Python, which brings its own", () => {
    expect(run("head -c 1 /etc/ssl/cert.pem | wc -c")).toMatchObject({ status: 0, stdout: expect.stringMatching(/^\s*1\n$/) })
    // venv keeps to itself why pip failed, so pip is asked again
    expect(run("python3 -m venv .venv || .venv/bin/python3 -m ensurepip --default-pip; ls .venv/bin/python3 .venv/bin/pip")).toMatchObject({ status: 0, stdout: expect.stringMatching(/^\.venv\/bin\/pip\n\.venv\/bin\/python3\n$/) })
  }, 60_000)

  // /usr/bin/cc only leads to Xcode, or to the command line tools
  test("★ the compiler of the system", () => {
    expect(run("echo 'int main(void) { return 0; }' > a.c && /usr/bin/cc a.c -o a.out && ./a.out && echo ran")).toMatchObject({ status: 0, stdout: "ran\n" })
  }, 60_000)

  test("★ /dev/stderr, a pipe as a file, and a terminal of its own", () => {
    expect(run("echo one > /dev/stderr")).toEqual({ status: 0, stdout: "", stderr: "one\n" })
    expect(run("echo two | tee >(cat >&2) > /dev/null; sleep 0.2", "/bin/bash")).toEqual({ status: 0, stdout: "", stderr: "two\n" })
    expect(run("python3 -c 'import pty; print(pty.spawn([\"/bin/echo\", \"three\"]))' < /dev/null")).toMatchObject({ status: 0, stdout: expect.stringContaining("three") })
  })

  test("a temporary folder with room behind it for the name of a socket", () => {
    expect(access.scratch().length).toBeLessThan(60)
  })
})

test.skipIf(sandboxBackend(tmpdir()) !== "bubblewrap")("inside bubblewrap the system tools work and nothing can be left behind for later", () => {
  const { dir, root, done } = repository()
  const access = new AccessManager(root, async () => "reject")
  access.sandboxEnabled = true
  const execute = (command: string) => {
    const shell = sandboxShell(resolveShell(), access)
    return spawnSync(shell.file, shell.argsFor(command), { cwd: root, env: { ...process.env, ...shell.env }, encoding: "utf8" })
  }
  try {
    writeFileSync(join(root, ".env.example"), "KEY=")
    expect(execute("id -un && awk 'BEGIN { print 1 + 1 }' && cat .env.example")).toMatchObject({ status: 0, stderr: "", stdout: expect.stringMatching(/^\S+\n2\nKEY=$/) })
    expect(execute("echo new > ordinary && cat ordinary").stdout).toBe("new\n")
    for (const path of [".git/hooks/pre-commit", ".git/config", ".alfa/mcp.json", ".alfa/skills"]) {
      expect(execute(`echo planted > ${path}`).status).not.toBe(0)
      expect(execute(`mkdir -p x && mv x ${path}`).status).not.toBe(0)
    }
    expect(execute("mv .git/hooks .git/old").status).not.toBe(0)
    expect(execute("mv .alfa old").status).not.toBe(0)
    expect(readFileSync(join(root, ".git", "config"), "utf8")).toBe("[core]\n")
    expect(existsSync(join(root, ".git", "hooks", "pre-commit"))).toBe(false)
  } finally { access.dispose(); done(); rmSync(dir, { recursive: true, force: true }) }
})
