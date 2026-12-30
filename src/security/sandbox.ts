/**
 * ★ Analyzing the command string is not isolation. Each spawn generates an OS policy from
 * the path ledger, and the child process inherits it.
 * When enabled and no backend is available, execution is refused — no automatic
 * downgrade; only an explicit user opt-out returns to the host shell (auto keeps the
 * setting). A backend is available only if it actually runs here; see sandboxBlocked.
 * MCP and trusted extensions are host code and fall outside this promise.
 * Linux mounts the runtime libraries and authorized directories onto an empty root; macOS
 * uses Seatbelt to deny file reads and writes by default. macOS ICU timezone data is
 * a read-only runtime dependency outside /System; denying it makes Bun/JSC SIGTRAP
 * before tests can execute. Grant its version-independent container, never all of /var.
 *
 * ★ The two differ in what a program sees of a closed file: with bubblewrap there is none, and
 * Seatbelt says "Operation not permitted". Many programs go on without a file that is missing and
 * give up at a refusal, git and curl among them. So Seatbelt has to open what they look for.
 */
import { gitsOwnFiles } from "../env/git.ts"
import { developerFolder, installed } from "../env/installed.ts"
import { buildChildEnv, plainEnv } from "../env/whitelist.ts"
import { configDir, dataDir } from "../util/xdg.ts"
import { existsSync, mkdirSync, readdirSync, statSync, type Dirent } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Shell } from "../env/shell.ts"
import type { AccessManager, Grant } from "./access.ts"
import { canonicalPath, within } from "../fs/guard.ts"
import { isSecretPath } from "../permission/auto/secrets.ts"

/**
 * What programs need to start at all. Debian and Ubuntu link awk, cc and java through
 * /etc/alternatives, and git and ssh fail for a user that /etc/passwd doesn't name.
 */
const runtime = [
  "/usr", "/bin", "/sbin", "/lib", "/lib64", "/nix/store", "/run/current-system", "/home/linuxbrew/.linuxbrew",
  ...["alternatives", "ca-certificates", "crypto-policies", "debian_version", "fonts", "gai.conf", "gitconfig", "group", "host.conf", "hosts", "java", "ld.so.cache", "ld.so.conf", "ld.so.conf.d", "localtime", "lsb-release", "maven", "mime.types", "nsswitch.conf", "os-release", "passwd", "pki", "protocols", "resolv.conf", "services", "ssl", "timezone"].map((name) => `/etc/${name}`),
  "/System", "/Library/Apple", "/Library/Developer/CommandLineTools", "/Library/Frameworks", "/Library/Java/JavaVirtualMachines", "/opt/homebrew", "/opt/local", "/private/var/db/dyld", "/private/var/db/timezone",
  // Python opens the list of file types as soon as it is there, and pip gives up when it may not
  ...["apache2/mime.types", "group", "hosts", "passwd", "paths", "paths.d", "protocols", "resolv.conf", "services", "shells", "ssl"].map((name) => `/private/etc/${name}`),
]

/**
 * Tools installed for one user, read-only. ⚠ Only the parts that hold programs: `.cargo`,
 * `.config/git` and `.local/share/uv` keep credentials next to them.
 */
const TOOLCHAINS = [
  ".asdf", ".bun", ".cargo/bin", ".cargo/env", ".cargo/config.toml", ".cargo/git", ".cargo/registry", ".config/git/attributes", ".config/git/config", ".config/git/ignore", ".deno", ".fnm", ".gitconfig",
  ".local/bin", ".local/lib", ".local/pipx", ".local/share/fnm", ".local/share/mise", ".local/share/pipx", ".local/share/pnpm", ".local/share/uv/python", ".local/share/uv/tools",
  ".npm-global", ".nvm", ".pyenv", ".rbenv", ".rustup", ".rvm", ".sdkman/candidates", ".volta", "go/bin", "go/pkg/mod",
  "Library/Application Support/fnm", "Library/Python", "Library/pnpm",
]

/** Hidden even where the user opened a directory around them */
const PRIVATE = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config/gcloud", ".config/gh", ".config/alfa", ".local/share/alfa", ".local/share/keyrings", ".local/share/uv/credentials", ".password-store",
  ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".config/git/credentials", ".cargo/credentials", ".cargo/credentials.toml",
]

const readable = (): string[] => [...runtime, ...TOOLCHAINS.map((path) => join(homedir(), path))].filter((path) => existsSync(path))

/** With Xcode the programs in /usr/bin only lead there. Its libraries lie next to the folder with the tools */
function xcode(): string[] {
  const chosen = process.platform === "darwin" ? developerFolder() : undefined
  return chosen ? [chosen.replace(/(\.app\/Contents)\/Developer$/, "$1")] : []
}

/** Namespace and mount flags every bubblewrap run starts with; the probe uses the same ones */
const BWRAP_BASE = ["--die-with-parent", "--new-session", "--unshare-user", "--cap-drop", "ALL", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"]

/** @param root The workspace: a bwrap in there is not the system's */
export function sandboxBackend(root: string): "seatbelt" | "bubblewrap" | "unavailable" {
  if (process.platform === "darwin" && existsSync(SANDBOX_EXEC) && sandboxBlocked(root) === undefined) return "seatbelt"
  if (process.platform === "linux" && installed("bwrap", root) && sandboxBlocked(root) === undefined) return "bubblewrap"
  return "unavailable"
}

const SANDBOX_EXEC = "/usr/bin/sandbox-exec"

/**
 * Why the sandbox of this system can't run here, or undefined when it can (or isn't installed).
 *
 * ★ Installed is not the same as usable. Ubuntu 23.10 and later let AppArmor refuse
 *   unprivileged user namespaces, and bwrap then dies with "setting up uid map:
 *   Permission denied" before running anything. Checking only for the binary reported
 *   the sandbox as on, then failed every shell command with that message. It also made
 *   the sandbox tests look like they passed: "reading outside is refused" held only
 *   because nothing could run at all. So one real run, with the same flags as every
 *   command, decides; the answer is cached for the process. The same on macOS: it refuses a
 *   sandbox inside another one, and a profile with one sign it doesn't know.
 */
export function sandboxBlocked(root: string): string | undefined {
  const mac = process.platform === "darwin", program = mac ? SANDBOX_EXEC : process.platform === "linux" ? installed("bwrap", root) : undefined
  if (!program || !existsSync(program)) return undefined
  if (probed?.path === program) return probed.blocked
  let blocked: string | undefined
  try {
    const args = mac ? ["-p", seatbeltProfile([{ path: root, mode: "write", directory: true, persistent: false }]), "/usr/bin/true"] : ["--ro-bind", "/", "/", ...BWRAP_BASE, "--", "true"]
    const run = Bun.spawnSync([program, ...args], { env: plainEnv(), stdout: "ignore", stderr: "pipe", timeout: 5_000 })
    if (run.exitCode !== 0) blocked = run.stderr.toString().trim() || `${mac ? "sandbox-exec" : "bwrap"} exited with ${run.exitCode ?? "a signal"}`
  } catch (error) {
    blocked = (error as Error).message
  }
  probed = { path: program, blocked }
  return blocked
}
let probed: { path: string; blocked: string | undefined } | undefined

/** What to do about a blocked sandbox, for the error the model reads (English on purpose) */
export function blockedAdvice(detail: string): string {
  if (detail.startsWith("sandbox-exec")) return `macOS refuses it (${detail}). If alfa was started by a program that is in a sandbox itself, start it from a terminal.`
  return /uid map|user namespace|Operation not permitted|Permission denied/i.test(detail)
    ? `bubblewrap is installed but cannot create a user namespace here (${detail}). On Ubuntu 23.10 and later, AppArmor restricts unprivileged user namespaces; bwrap needs an AppArmor profile that allows \`userns\`. The alfa-sandbox skill has the steps.`
    : `bubblewrap is installed but failed to start (${detail}).`
}
export function sandboxStatus(access: AccessManager): ReturnType<typeof sandboxBackend> | "off" {
  return access.sandboxActive ? sandboxBackend(access.root) : "off"
}
/**
 * @param opened What the user granted, as opposed to what every command gets
 * @param root The workspace
 * @param scratch The temporary folder of the commands
 */
export function seatbeltProfile(grants: Grant[], opened: Grant[] = [], root = grants[0]?.path ?? "/", scratch?: string): string {
  const clause = (path: string, directory: boolean) => `(${directory ? "subpath" : "literal"} ${JSON.stringify(canonicalPath(path))})`
  const reads = [...readable(), ...xcode(), ...gitsOwnFiles(root).filter((path) => existsSync(path) && !isSecretPath(path, "/"))].map((path) => clause(path, statSync(path).isDirectory()))
  const writes: string[] = []
  for (const g of grants) {
    reads.push(clause(g.path, g.directory))
    if (g.mode === "write") writes.push(clause(g.path, g.directory))
  }
  const later = runLater(grants).map((path) => clause(path, true)), reopened = openedAgain(grants, opened).map((g) => clause(g.path, g.directory))
  const privatePaths = PRIVATE.map(p => clause(`${homedir()}/${p}`, true)).concat([clause(configDir(), true), clause(dataDir(), true)])
  // The last clause that matches decides. ⚠ No `-` at the end of a bracket in these patterns: macOS
  // reads it as a range up to the `]`, refuses the whole profile, and then no command runs
  const template = `(regex #"(^|/)[.]env([.]|_|-)(example|sample|template|dist|defaults?)$")`
  // ★ Names are closed only where the user's files are, as on Linux. For the whole disk this took the
  // certificates of the system away, and with them every https connection, and kept \`venv\` from
  // writing the ones that pip brings along. Nor in the temporary folder: what is there the commands
  // made themselves, pip unpacks its certificates to it
  const users = grants.filter((g) => g.path !== scratch)
  const inGrants = `(require-any ${users.map((g) => clause(g.path, g.directory)).join(" ")})`
  const secrets = `(require-any (regex #"(^|/)([.]ssh|[.]gnupg|[.]aws|[.]kube|[.]docker)(/|$)") (regex #"(^|/)([.]env(([.]|~|_|-)[^/]*)?|[.]netrc|[.]npmrc|[.]pypirc|[^/]*[.](pem|key|p12|pfx))$"))`
  const published = grants.some((g) => /\/(?:node_modules|site-packages|\.git)\//.test(`${g.path}/`)) ? "" : ` (require-not (regex #"/(node_modules|site-packages|[.]git)/"))`
  // The shells open /dev/stderr and what \`>(…)\` makes by themselves. A terminal only if it was made
  // in the sandbox: another one is where the user types. Behind /dev is what git in /usr/bin looks up:
  // which developer tools are chosen, whether their licence was accepted, and xcrun_db, where it notes
  // what it found. ⚠ Not to be written: outside, the next git would start what stands in there
  return `(version 1)
(deny default)
(allow process* signal sysctl-read mach-lookup ipc-posix* network* file-read-metadata pseudo-tty)
(allow file-read* ${reads.join(" ")} (literal "/") (literal ${JSON.stringify(canonicalPath(process.execPath))}) (subpath "/dev") (literal "/private/var/db/xcode_select_link") (literal "/Library/Preferences/com.apple.dt.Xcode.plist") (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db"))
(allow file-write* ${writes.join(" ")} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx") (require-all (regex #"^/dev/ttys[0-9]+") (extension "com.apple.sandbox.pty")))
${later.length > 0 ? `(deny file-write* ${later.join(" ")})\n` : ""}${reopened.length > 0 ? `(allow file-write* ${reopened.join(" ")})\n` : ""}(deny file-read-data file-write* ${privatePaths.join(" ")})
${users.length > 0 ? `(deny file-read-data file-write* (require-all ${inGrants} ${secrets}${published}))\n(allow file-read-data (require-all ${template} ${inGrants}))\n` : ""}${writes.length > 0 ? `(allow file-write* (require-all ${template} (require-any ${writes.join(" ")})))\n` : ""}`
}

/**
 * What a command could leave behind to be run later, outside the sandbox: a hook or a
 * setting that the user's own git executes, a server or skill that the next session loads.
 * Read-only, though the workspace around them is not.
 *
 * ⚠ bubblewrap can only cover what exists, and making `.alfa` for that would leave it in
 *   every project. There a missing one stays writable; .git/hooks is made, as git itself does.
 *   Where there is no `.git` yet it stays open on both, or `git init` fails.
 */
function runLater(grants: readonly Grant[]): string[] {
  const out: string[] = []
  for (const grant of grants) {
    if (!grant.directory || grant.mode !== "write") continue
    out.push(join(grant.path, ".alfa"))
    const git = grant.path.endsWith("/.git") ? grant.path : join(grant.path, ".git")
    if (existsSync(git)) out.push(...["hooks", "config", "config.worktree"].map((name) => join(git, name)))
    const modules = join(git, "modules")
    if (existsSync(modules)) for (const found of new Bun.Glob("**/{hooks,config}").scanSync({ cwd: modules, dot: true, onlyFiles: false })) out.push(join(modules, found))
  }
  return out
}

/** A grant for exactly such a path, or for the .git around it, was given on purpose */
function openedAgain(grants: readonly Grant[], opened: readonly Grant[]): Grant[] {
  const covered = runLater(grants), bases = new Set(runLaterBases(grants))
  return opened.map((g) => ({ ...g, path: canonicalPath(g.path) }))
    .filter((g) => g.mode === "write" && !bases.has(g.path) && covered.some((path) => within(g.path, path) || within(path, g.path)))
}
const runLaterBases = (grants: readonly Grant[]): string[] => grants.filter((g) => g.directory).map((g) => g.path)

const CACHES = { GOCACHE: "go-build", npm_config_cache: "npm", XDG_CACHE_HOME: "cache", PIP_CACHE_DIR: "pip", CLANG_MODULE_CACHE_PATH: "clang" }

export function sandboxShell(shell: Shell, access: AccessManager, extra: Grant[] = []): Shell {
  const scratch = access.scratch()
  // The last one is for zsh, which writes the text of a here-document to /tmp/zsh… whatever TMPDIR says
  const env = { ...(access.unrestricted ? buildChildEnv(process.env, process.platform, true).env : {}), TMPDIR: scratch, TMP: scratch, TEMP: scratch, TMPPREFIX: join(scratch, "zsh") }
  if (!access.sandboxActive) return { ...shell, env: { ...shell.env, ...env } }
  const grants = effectiveGrants([{ path: access.root, mode: "write", directory: true, persistent: false }, ...access.list(), ...extra, { path: scratch, mode: "write", directory: true, persistent: false } ])
  switch (sandboxBackend(access.root)) {
    case "seatbelt": {
      const profile = seatbeltProfile(grants, access.list(), access.root, canonicalPath(scratch))
      // With bubblewrap the home folder is an empty one that can be written. Here it is closed, and go and npm give up without their caches
      const caches = Object.fromEntries(Object.entries(CACHES).flatMap(([name, folder]) => (process.env[name] === undefined ? [[name, join(scratch, folder)]] : [])))
      return { ...shell, env: { ...caches, ...env }, file: SANDBOX_EXEC, argsFor: command => ["-p", profile, shell.file, ...shell.argsFor(command)] }
    }
    case "bubblewrap": {
      const args = [...BWRAP_BASE, ...bubblewrapMounts(grants, access.list())]
      return { ...shell, env, file: installed("bwrap", access.root)!, argsFor: command => [...args, "--", shell.file, ...shell.argsFor(command)] }
    }
    default: {
      const blocked = sandboxBlocked(access.root)
      throw new Error(blocked
        ? `OS sandbox unavailable: ${blockedAdvice(blocked)} Shell execution is blocked until that is fixed or the user turns the sandbox off in Settings. File tools remain available.`
        : "OS sandbox unavailable. Shell execution is blocked. On Linux install bubblewrap through your OS package manager; on Windows use WSL. File tools remain available.")
    }
  }
}

/** Later mounts lie on top of earlier ones, so the order is the policy: secrets are covered last */
export function bubblewrapMounts(grants: Grant[], opened: Grant[] = []): string[] {
  const args = readable().flatMap((path) => ["--ro-bind", path, path])
  if (existsSync(process.execPath)) args.push("--ro-bind", process.execPath, process.execPath)
  for (const g of grants) {
    if (!existsSync(g.path)) throw new Error(`Sandbox cannot mount a missing path: ${g.path}. Create it with the file tool first.`)
    args.push(g.mode === "write" ? "--bind" : "--ro-bind", g.path, g.path)
    const git = join(g.path, ".git")
    if (g.mode === "write" && g.directory && isDirectory(git)) try { mkdirSync(join(git, "hooks"), { recursive: true }) } catch {}
  }
  for (const path of runLater(grants)) if (existsSync(path)) args.push("--ro-bind", path, path)
  for (const g of openedAgain(grants, opened)) if (existsSync(g.path)) args.push("--bind", g.path, g.path)
  for (const path of protectedMounts(grants)) args.push(...(isDirectory(path) ? ["--tmpfs", path] : ["--ro-bind", "/dev/null", path]))
  return args
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

const SECRET = /^(?:\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.netrc|\.npmrc|\.pypirc|\.env(?:[.~_-].*)?|.*\.(?:pem|key|p12|pfx))$/
/** Written to be read and copied; without it a project can't be set up inside the sandbox */
const TEMPLATE = /^\.env[._-](?:example|sample|template|dist|defaults?)$/
/** Too large to walk before a command, and what lies in them is published anyway */
const SKIP = new Set([".git", "node_modules", "site-packages"])
const SCAN_LIMIT = 200_000
const SCAN_TTL_MS = 30_000

/**
 * Linux mounts have no path-regex deny, so secret files already present in the granted
 * trees are masked before running.
 *
 * ★ The list is kept for half a minute. Walking a large tree before every command took
 *   longer than most commands; what is new in between is a file made in this session.
 */
export function protectedMounts(grants: Grant[]): string[] {
  const result = new Set<string>()
  for (const path of [configDir(), dataDir(), ...PRIVATE.map(p => `${homedir()}/${p}`)]) {
    if (existsSync(path) && grants.some(g => within(canonicalPath(path), g.path))) result.add(canonicalPath(path))
  }
  const key = grants.map((g) => `${g.directory ? "d" : "f"}${g.path}`).join("\0")
  if (scanned?.key !== key || Date.now() - scanned.at > SCAN_TTL_MS) scanned = { key, at: Date.now(), paths: secretFiles(grants) }
  for (const path of scanned.paths) if (existsSync(path)) result.add(path)
  return [...result].sort((a,b) => a.length-b.length).filter((path, i, all) => !all.slice(0,i).some(parent => within(path,parent)))
}
let scanned: { key: string; at: number; paths: string[] } | undefined

function secretFiles(grants: readonly Grant[]): string[] {
  const secret = (name: string) => SECRET.test(name) && !TEMPLATE.test(name)
  const out: string[] = []
  let visited = 0
  const walk = (directory: string): void => {
    let entries: Dirent[]
    try { entries = readdirSync(directory, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (++visited > SCAN_LIMIT) throw new Error("Sandbox credential scan exceeded its limit. Grant narrower working directories.")
      const path = join(directory, entry.name)
      if (secret(entry.name)) {
        // A mount can't lie on a link, so it goes on the file behind it
        if (!entry.isSymbolicLink()) out.push(path)
        else if (!isDirectory(path)) { const real = canonicalPath(path); if (grants.some((g) => within(real, g.path))) out.push(real) }
      } else if (entry.isDirectory() && !SKIP.has(entry.name)) walk(path)
    }
  }
  for (const grant of grants) {
    if (grant.directory) walk(grant.path)
    else if (grant.path.split("/").some(secret)) out.push(grant.path)
  }
  return out
}

/**
 * A repeated read-only request for cwd must not remount an already write-granted root as
 * read-only; nested mounts must go parent first, child after.
 */
export function effectiveGrants(input: Grant[]): Grant[] {
  const byPath = new Map<string, Grant>()
  for (const g of input) {
    const path = canonicalPath(g.path), previous = byPath.get(path)
    byPath.set(path, { ...g, path, mode: previous?.mode === "write" ? "write" : g.mode, directory: g.directory || previous?.directory === true })
  }
  const all = [...byPath.values()]
  return all.filter(g => !all.some(parent => parent !== g && parent.directory && within(g.path,parent.path) && (parent.mode === "write" || g.mode === "read"))).sort((a,b) => a.path.length-b.path.length)
}
