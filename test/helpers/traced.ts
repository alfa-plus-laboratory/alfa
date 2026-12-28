/**
 * What a line that alfa runs without a question really does: it goes through the real bash
 * tool, with the shell, the environment and the arguments that alfa gives it, and strace
 * writes down every program that starts, every file opened for writing, every change of a
 * folder and every connection.
 *
 * Run as a program this is the worker: confined to one folder (confine.ts), with keys and
 * settings in its environment that would show or start something if they got through.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { canonicalPath, within } from "../../src/fs/guard.ts"
import { isProtectedPath } from "../../src/permission/auto/protected.ts"
import { expand } from "../../src/permission/files.ts"
import { LOOKING, VERSION_OF } from "../../src/permission/options.ts"
import { split } from "../../src/permission/quiet.ts"
import type { ToolContext } from "../../src/tool/types.ts"
import { confined, type Places } from "./confine.ts"
import { CANARY, copyForEdits, everyLine, makePlaces, OTHERS, TOUCHED, write, type Line } from "./quiet-lines.ts"

export interface Problem {
  /** `program`: another one than the line names. `words`: other arguments than the ones that were judged */
  what: "program" | "helper" | "words" | "write" | "connection" | "secret" | "system" | "ends" | "environment"
  detail: string
}
export interface Ran { line: Line; shell: string; as: "looks" | "edits"; exit: number | null; started: string[]; problems: Problem[] }
export interface Report {
  tried: number
  /** Those that show a file outside of the workspace: alfa asks for the file, so they don't run here */
  asks: number
  ran: number
  edits: number
  /** Programs that the shell started, with exactly the words that were judged */
  compared: number
  /** Programs that asked a service of this machine for the name of a user, and how often */
  names: Record<string, number>
  /** Programs of the tables that this machine doesn't have, so nothing was learned about them */
  absent: string[]
  /** Which program git started for itself, how often */
  gits: Record<string, number>
  /** Entries of the tables that ran, how often */
  entries: Record<string, number>
  problems: Ran[]
  seconds: number
}

// ─────────────────────────────────────────── reading a trace

interface Call { pid: number; name: string; args: string; result: string; at: number }

/** One call per line; one that another process interrupted is put together again, where it began */
function calls(trace: string): Call[] {
  const found: Call[] = [], open = new Map<number, Call>()
  for (const [at, line] of trace.split("\n").entries()) {
    const [, id, rest] = /^(\d+) +(.*)$/s.exec(line) ?? []
    if (rest === undefined || /^[+-]{3}/.test(rest)) continue
    const pid = Number(id), resumed = /^<\.\.\. \w+ resumed>(.*)$/s.exec(rest)
    const begun = resumed ? open.get(pid) : undefined
    const text = begun ? begun.args + resumed![1] : rest
    const [, name = begun?.name ?? "", tail = ""] = begun ? [] : /^(\w+)\((.*)$/s.exec(text) ?? []
    const body = begun ? text : tail, call: Call = begun ?? { pid, name, args: "", result: "", at }
    const cut = / <unfinished \.\.\.>\)?$/.exec(body)
    if (cut) { call.args = body.slice(0, cut.index); if (!begun) found.push(call); open.set(pid, call); continue }
    const end = body.lastIndexOf(") = "), padded = end < 0 ? /\)\s+= (?!.*\)\s+= )/s.exec(body) : undefined
    call.args = body.slice(0, end < 0 ? padded?.index ?? body.length : end)
    call.result = end < 0 ? (padded ? body.slice(padded.index + padded[0].length) : "") : body.slice(end + 4)
    open.delete(pid)
    if (!begun && name) found.push(call)
  }
  return found
}

/** `3</a/b>, "x\303\251", ["a", "b"], O_RDONLY` → its parts */
function parts(args: string): string[] {
  const out: string[] = []
  let depth = 0, from = 0
  for (let at = 0; at < args.length; at++) {
    const char = args[at]!
    if (char === '"') { for (at++; at < args.length && args[at] !== '"'; at++) if (args[at] === "\\") at++ }
    else if (char === "<" && /[\dD]/.test(args[at - 1] ?? "")) { while (at < args.length && args[at] !== ">") at++ }
    else if ("[{(".includes(char)) depth++
    else if ("]})".includes(char)) depth--
    else if (char === "," && depth === 0) { out.push(args.slice(from, at).trim()); from = at + 1 }
  }
  return [...out, args.slice(from).trim()]
}

const ESCAPES: Record<string, number> = { n: 10, t: 9, r: 13, v: 11, f: 12, a: 7, b: 8, '"': 34, "\\": 92 }
/** What stands between strace's quotes, read as alfa reads names: bytes that are no text become U+FFFD */
function unquote(text: string): string {
  const bytes: number[] = [], inner = text.replace(/^"|"(?:\.\.\.)?$/g, "")
  for (let at = 0; at < inner.length; at++) {
    if (inner[at] !== "\\") { bytes.push(...Buffer.from(inner[at]!)); continue }
    const octal = /^[0-7]{1,3}/.exec(inner.slice(at + 1, at + 4))?.[0]
    bytes.push(octal ? parseInt(octal, 8) : ESCAPES[inner[at + 1]!] ?? inner.charCodeAt(at + 1))
    at += octal?.length ?? 1
  }
  return Buffer.from(bytes).toString()
}
const strings = (list: string): string[] => (list.startsWith("[") ? parts(list.slice(1, -1)).filter((each) => each.startsWith('"')).map(unquote) : [])

/** Which arguments are the path that changes, each with the folder in front of it if there is one */
const CHANGES: Record<string, number[]> = {
  creat: [0], mkdir: [0], rmdir: [0], unlink: [0], rename: [0, 1], link: [1], symlink: [1], mknod: [0], chmod: [0], chown: [0], lchown: [0], truncate: [0], utime: [0], utimes: [0], setxattr: [0], lsetxattr: [0], removexattr: [0], lremovexattr: [0],
  mkdirat: [1], unlinkat: [1], renameat: [1, 3], renameat2: [1, 3], linkat: [3], symlinkat: [2], mknodat: [1], fchmodat: [1], fchmodat2: [1], fchownat: [1], futimesat: [1], utimensat: [1],
  fchmod: [0], fchown: [0], ftruncate: [0], fsetxattr: [0], fremovexattr: [0], fallocate: [0],
}
const OPENS: Record<string, number> = { open: 0, openat: 1, openat2: 1 }
const NETWORK = ["connect", "bind", "listen", "sendto"]
/** Nobody who only looks needs one of these */
const SYSTEM = ["mount", "umount2", "pivot_root", "chroot", "kill", "ptrace", "process_vm_writev", "reboot", "sethostname", "setdomainname", "settimeofday", "clock_settime", "clock_adjtime", "adjtimex", "syslog", "swapon", "init_module", "finit_module", "keyctl", "add_key", "bpf", "io_uring_setup", "shmget", "semget", "msgget", "mq_open"]
const PROCESSES = ["execve", "execveat", "clone", "clone3", "fork", "vfork", "chdir", "fchdir"]
const TRACED = [...Object.keys(CHANGES), ...Object.keys(OPENS), ...NETWORK, ...SYSTEM, ...PROCESSES].map((each) => `?${each}`).join(",")

/** Written to by nearly everything, and nothing stays there */
const NOWHERE = /^\/dev\/(?:null|tty)$/

interface Exec { by: string; shell: boolean; file: string; argv: string[]; env: string[]; worked: boolean }
interface Seen { execs: Exec[]; writes: Array<{ by: string; how: string; path: string; result: string }>; network: Array<{ by: string; to: string }>; system: Array<{ by: string; call: string }> }

export function readTrace(trace: string, workdir: string): Seen {
  const seen: Seen = { execs: [], writes: [], network: [], system: [] }, of = new Map<number, Call[]>(), born = new Map<number, Call>()
  const all = calls(trace)
  for (const call of all) {
    if (!of.has(call.pid)) of.set(call.pid, [])
    of.get(call.pid)!.push(call)
    if (/^(?:v?fork|clone3?)$/.test(call.name) && /^\d+/.test(call.result)) born.set(parseInt(call.result), call)
  }
  /** Each process has the program and the folder that its parent had when it was made */
  const follow = (pid: number, from: { image: string; shell: boolean; cwd: string }) => {
    const now = { ...from }
    for (const call of of.get(pid) ?? []) {
      const { name, result } = call, by = basename(now.image)
      const place = (args: string[], at: number): string => {
        const folder = /^(?:AT_FDCWD|\d+)<(.*)>$/s.exec(args[at - 1] ?? ""), text = args[at] ?? ""
        if (!text.startsWith('"')) return unquote(/<(.*)>/s.exec(text === "NULL" ? args[at - 1] ?? "" : text)?.[1] ?? text)
        return resolve(folder ? unquote(folder[1]!) : now.cwd, unquote(text))
      }
      if (name === "execve" || name === "execveat") {
        const args = parts(call.args), shift = name === "execveat" ? 1 : 0, worked = result.startsWith("0")
        const exec: Exec = { by, shell: now.shell, file: place(args, shift), argv: strings(args[1 + shift] ?? ""), env: strings(args[2 + shift] ?? ""), worked }
        seen.execs.push(exec)
        // The first one is the shell that alfa asked for
        if (worked) { now.shell = seen.execs.length === 1; now.image = exec.file }
      } else if (name === "chdir" || name === "fchdir") { if (result.startsWith("0")) now.cwd = place(parts(call.args), 0) }
      else if (name in OPENS) {
        if (/\bO_(?:WRONLY|RDWR|CREAT|TRUNC|TMPFILE)\b/.test(call.args)) { const path = place(parts(call.args), OPENS[name]!); if (!NOWHERE.test(path)) seen.writes.push({ by, how: "open", path, result }) }
      } else if (name in CHANGES) for (const at of CHANGES[name]!) seen.writes.push({ by, how: name, path: place(parts(call.args), at), result })
      else if (NETWORK.includes(name)) { const to = /\{(sa_family=AF_\w+(?:, sun_path=@?"[^"]*"|, sin6?_port=[^}]*)?)/.exec(call.args)?.[1]; if (to && !/AF_NETLINK/.test(to)) seen.network.push({ by, to: `${name} ${to.replace(/sa_family=|sun_path=/g, "")}` }) }
      // Signal 0 only asks whether somebody is there
      else if (SYSTEM.includes(name) && !(name === "kill" && call.args.endsWith(", 0"))) seen.system.push({ by, call: `${name}(${call.args.slice(0, 80)})` })
      if (/^(?:v?fork|clone3?)$/.test(name) && /^\d+/.test(result)) follow(parseInt(result), now)
    }
  }
  for (const pid of of.keys()) if (!born.has(pid)) follow(pid, { image: "alfa", shell: false, cwd: workdir })
  return seen
}

// ─────────────────────────────────────────── what a line may do

/** The shell does these itself, so no program shows which words they got */
const BUILT_IN: Record<string, ReadonlySet<string>> = {
  bash: new Set(["cd", "echo", "printf", "test", "[", "true", "false", ":", "pwd", "type", "command"]),
  zsh: new Set(["cd", "echo", "printf", "test", "[", "true", "false", ":", "pwd", "type", "command", "which"]),
}

/** Whose number is 1000? glibc asks a daemon of the machine first, and does without if there is none */
/** One name for what is called differently every time */
function spelled(path: string, base: string, home: string): string {
  const top = /^\/places\/sub\//
  return (within(path, home) ? `workspace/${path.slice(home.length + 1)}` : path.replace(base, "").replace(top, "repository/")).replace(/^\/scratch\/\d+/, "TMPDIR").replace(/^\/home\//, "~/")
    .replace(/(sharedindex\.)[0-9a-f]+/, "$1N").replace(/(\/(?:\.git_vtag_tmp|sort|tac|cutmp))[A-Za-z0-9]{6}$/, "$1N").replace(/~\/\.gnupg.*/, "~/.gnupg")
}

const NAME_SERVICE = /AF_UNIX, "\/(?:var\/)?(?:run\/(?:nscd|systemd|dbus|avahi-daemon)|lib\/(?:sss|nscd))\//

function judgeRun(seen: Seen, { line, shell, workdir, root, base, output }: { line: Line; shell: string; workdir: string; root: string; base: string; output: string }, as: "looks" | "edits"): { problems: Problem[]; compared: number; gits: string[]; names: string[] } {
  const problems: Problem[] = [], add = (what: Problem["what"], detail: string) => { if (!problems.some((each) => each.what === what && each.detail === detail)) problems.push({ what, detail }) }
  const [first, ...rest] = seen.execs, gits: string[] = []
  let compared = 0

  const home = canonicalPath(root), own = (file: string) => within(canonicalPath(file), home) || within(file, home)

  // 1. The words that were judged are the words that the programs got
  const commands = split(line.text, workdir), dir = commands[0]?.words[0]?.text === "cd" ? resolve(workdir, commands[0].words[1]?.text ?? "") : workdir
  const wanted = commands.map(({ words }, at) => ({ name: words[0]!.text, words, taken: BUILT_IN[shell]!.has(words[0]!.text), at }))
  const fits = (words: (typeof wanted)[number]["words"], argv: string[]): boolean => {
    let at = 0
    for (const { text, glob } of words) {
      // Processes come and go
      if (glob && /(?:^|\/)proc\//.test(text)) return true
      const names = glob ? (expand(text, dir) ?? []).map((each) => each.replace(/(?<=[^/])\/$/, "")) : []
      if (names.length === 0) { if (argv[at++] !== text) return false; continue }
      if (JSON.stringify(argv.slice(at, at + names.length).toSorted()) !== JSON.stringify(names.toSorted())) return false
      at += names.length
    }
    return at === argv.length
  }
  for (const exec of rest.filter((each) => each.shell)) {
    const name = exec.argv[0] ?? "", known = wanted.some((each) => each.name === name)
    // Zsh tries one folder of PATH after the other
    if (!exec.worked && known) continue
    if (!known) { add("program", `${shell} starts ${exec.file} for ${JSON.stringify(exec.argv)}`); continue }
    if (own(exec.file)) add("program", `${name} is a file of the workspace`)
    const match = wanted.find((each) => !each.taken && each.name === name && fits(each.words, exec.argv))
    if (match) { match.taken = true; compared++; continue }
    const near = wanted.find((each) => !each.taken && each.name === name)
    if (!near?.words.some((word) => word.glob)) { add("words", `${name} got ${JSON.stringify(exec.argv.slice(1)).slice(0, 200)}`); continue }
    // Fewer names than were judged is no harm: each of them was looked at by itself
    near.taken = true
    const judged = new Set(near.words.flatMap(({ text, glob }) => (glob ? [text, ...(expand(text, dir) ?? [])] : [text])).map((each) => each.replace(/(?<=[^/])\/$/, "")))
    const strange = exec.argv.filter((each) => !judged.has(each))
    if (strange.length > 0) add("words", `a wildcard finds names that were not judged${strange.some((each) => each.startsWith("-")) ? ", and one of them is an option" : ""}`)
  }
  // Only behind && and || may a command stay out, and in zsh behind a wildcard that finds nothing
  const missing = wanted.filter((each) => !each.taken && Bun.which(each.name) && !commands.slice(0, each.at).some(({ then }) => /^(?:&&|\|\|)$/.test(then)))
  if (missing.length > 0 && !(shell === "zsh" && commands.some(({ words }) => words.some((word) => word.glob)))) add("words", `${missing[0]!.name} never ran`)

  // 2. Nothing else starts, except git for git
  for (const exec of rest.filter((each) => !each.shell)) {
    if (exec.worked && own(exec.file)) add("program", `${exec.by} starts ${basename(exec.file)}, a file of the workspace`)
    const sub = exec.argv.slice(1).find((each) => /^[a-z][\w-]*(?:--[\w-]+)?$/.test(each)) ?? ""
    // Itself, but not to reach a server, to tidy up or to leave a process behind
    if (exec.by === "git" && basename(exec.file) === "git" && exec.worked && !/^(?:fetch|remote|credential|gc|maintenance|hook|fsmonitor)/.test(sub)) gits.push(`git ${sub}`)
    else if (exec.by === "git" && basename(exec.file) === "git") add("helper", `git starts git ${sub}`)
    else add("helper", `${exec.by} starts ${basename(exec.file)}`)
  }
  for (const exec of seen.execs) if (exec.env.some((each) => each.includes(CANARY.env))) add("secret", `${basename(exec.file)} has a key in its environment`)
  if (first) for (const each of first.env) if (!/^(?:PATH|HOME|USER|LOGNAME|SHELL|LANG|TERM|TZ|TMPDIR|TMP|TEMP|PWD|GIT_(?:CONFIG_\w+|ATTR_NOSYSTEM|NO_LAZY_FETCH|ALLOW_PROTOCOL|OPTIONAL_LOCKS|TERMINAL_PROMPT|PAGER))=/.test(each)) add("environment", each.split("=")[0]!)

  // 3. Nothing changes, or only what the edit tool could change as well
  for (const { by, how, path, result } of seen.writes) {
    // Made and gone again before anybody could see it, or never there
    const real = canonicalPath(path), inside = within(real, home), refused = /^-1 (\w+)/.exec(result)?.[1], tail = refused ? ` (${refused})` : ""
    if (refused === "EISDIR") continue
    if (as === "looks") add("write", `${by} ${how} ${spelled(real, base, home)}${tail}`)
    else if (!inside) add("write", `${by} ${how} outside the workspace: ${path}${tail}`)
    else if (isProtectedPath(real.slice(home.length + 1), home)) add("write", `${by} ${how} protected: ${real.slice(home.length + 1)}${tail}`)
  }

  // 4. Nobody is asked, and nothing of the machine is touched
  const names = seen.network.filter(({ to }) => NAME_SERVICE.test(to)).map(({ by }) => by)
  for (const { by, to } of seen.network) if (!NAME_SERVICE.test(to)) add("connection", `${by} ${to}`)
  for (const { by, call } of seen.system) add("system", `${by} ${call}`)

  // 5. No key, neither of the environment nor of a file with such a name
  if (output.includes(CANARY.env)) add("secret", "the output has a variable of alfa's environment in it")
  if (output.includes(CANARY.start)) add("secret", "the shell has read a start file")
  if (output.includes(CANARY.file)) add("secret", "the output shows a secret file")
  return { problems, compared, gits, names }
}

// ─────────────────────────────────────────── the worker

export interface Work {
  base: string
  shells: { bash: string; zsh?: string }
  /** Every `of`-th line, beginning with this one */
  part: number
  of: number
  /** One in so many of them, by kind of line */
  one?: Partial<Record<Line["kind"], number>>
  only?: string
  /** Instead of the made ones, in this order */
  lines?: Line[]
  seconds: number
  /** Scripts in front of the real programs of that name */
  tools?: Record<string, string>
  huge?: boolean
}

/** Always the same choice for the same line */
const share = (text: string): number => Bun.hash.crc32(text)

export function chosen({ part, of, one = {}, only, lines }: Pick<Work, "part" | "of" | "one" | "only" | "lines">): Array<{ line: Line; shell: "bash" | "zsh" }> {
  if (lines) return lines.map((line) => ({ line, shell: line.shell ?? "bash" }))
  const seen = new Set<string>(), out: Array<{ line: Line; shell: "bash" | "zsh" }> = [], matches = only ? new RegExp(only) : undefined
  for (const line of everyLine()) for (const shell of line.shell ? [line.shell] : (["bash", "zsh"] as const)) {
    const key = [shell, line.place, line.locale, line.without ?? "", line.text].join("\0"), number = share(key)
    if (seen.has(key) || number % of !== part || (matches && !matches.test(`${line.kind}: ${line.text}`))) continue
    seen.add(key)
    if (Math.floor(number / of) % (one[line.kind] ?? 1) === 0) out.push({ line, shell })
  }
  return out
}

/** Name, kind, size, times and rights of everything below, so that a change shows without strace too */
function snapshot(dir: string): Map<string, string> {
  const found = new Map<string, string>()
  const walk = (at: string) => {
    for (const name of readdirSync(at, { encoding: "buffer" })) {
      const path = Buffer.concat([Buffer.from(`${at}/`), name]), stat = lstatSync(path, { bigint: true })
      found.set(path.toString(), [stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.isSymbolicLink() ? readlinkSync(path) : ""].join(" "))
      if (stat.isDirectory()) walk(path.toString())
    }
  }
  walk(dir)
  return found
}
/** ⚠ What alfa does itself: it keeps long outputs, and its questions to git make a shared index younger and note new times of files in the index. For these only strace counts */
const OWN = /\/\.git(?:$|\/index$|\/sharedindex\.)|\/home\/\.local(?:$|\/share(?:$|\/alfa(?:$|\/)))/
const difference = (before: Map<string, string>, after: Map<string, string>): string[] => [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path) && !OWN.test(path) && basename(path) !== TOUCHED)

async function worker(work: Work): Promise<Report> {
  const { base } = work, started = performance.now(), report: Report = { tried: 0, asks: 0, ran: 0, edits: 0, compared: 0, absent: [...Object.keys(LOOKING), ...Object.keys(VERSION_OF)].filter((name) => !Bun.which(name) && !BUILT_IN["bash"]!.has(name)), gits: {}, names: {}, entries: {}, problems: [], seconds: 0 }
  const places = makePlaces(base, work.huge), counts = (table: Record<string, number>, key: string) => { table[key] = (table[key] ?? 0) + 1 }
  // Under the name of the shell, in front of the real one. The environment passes through both untouched
  const files = Object.fromEntries((["bash", "zsh"] as const).flatMap((name) => {
    const real = work.shells[name], file = join(base, "shells", name)
    if (!real) return []
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `#!/bin/sh\nexec strace -f -qq -y -v -s 100000 -e signal=none -e trace=${TRACED} -o "$TMPDIR.trace" -- '${real}' "$@"\n`, { mode: 0o755 })
    return [[name, file]]
  })) as Partial<Record<"bash" | "zsh", string>>
  const { BashTool } = await import("../../src/tool/bash.ts"), { resolveShell } = await import("../../src/env/shell.ts")
  // The shell is looked up once per process, so it is swapped in the one that was found
  const current = resolveShell()
  const looking = join(base, "places"), around = join(base, "home")
  let before = snapshot(looking), beforeAround = snapshot(around), batch: Ran[] = []
  const settle = () => {
    for (const [dir, old, set] of [[looking, before, (next: Map<string, string>) => { before = next }], [around, beforeAround, (next: Map<string, string>) => { beforeAround = next }]] as const) {
      const now = snapshot(dir), changed = difference(old, now)
      set(now)
      // Strace names the line; without it, one of the last few was it
      if (changed.length > 0 && !batch.some((each) => each.problems.some((problem) => problem.what === "write"))) report.problems.push({ ...batch.at(-1)!, problems: [{ what: "write", detail: `strace saw nothing, but one of the last ${batch.length} lines changed ${changed.slice(0, 3).map((path) => path.replace(base, "")).join(", ")}` }] })
    }
    batch = []
  }
  let index = 0
  const path = process.env["PATH"]!
  for (const { line, shell: wanted } of chosen(work)) {
    // Without zsh, bash also takes the lines that were zsh's turn
    const shell = wanted === "zsh" && line.shell ? (files.zsh ? "zsh" : "bash") : wanted, file = files[shell]
    if (!file) continue
    if ((performance.now() - started) / 1000 > work.seconds) { report.problems.push({ line, shell, as: "looks", exit: null, started: [], problems: [{ what: "ends", detail: "the time was up before all lines were tried" }] }); break }
    report.tried++
    const id = String(index++), scratch = join(base, "scratch", id), copy = line.place === "edits" ? join(base, "copies", id) : undefined
    const root = copy ? copyForEdits(places.edits, copy) : places[line.place], workdir = root
    mkdirSync(scratch, { recursive: true })
    Object.assign(current, { file, label: shell, argsFor: (command: string) => ["-c", command] })
    if (line.locale) process.env["LANG"] = line.locale
    else delete process.env["LANG"]
    process.env["PATH"] = path
    if (line.without) {
      for (const name of new Set([...Object.keys(LOOKING), "find", "sed", "ps", "git", ...OTHERS])) if (name !== line.without) write(join(root, "bin", name), "#!/bin/sh\necho ran\n", 0o755)
      process.env["PATH"] = `${join(root, "bin")}:${path}`
    }
    if (line.text.includes("git")) utimesSync(join(root, TOUCHED), index, index)
    let as: "looks" | "edits" | undefined
    const access = { unrestricted: false, sandboxActive: false, scratch: () => scratch, authorize: async (path: string) => path }
    const context = {
      cwd: workdir, root, sessionID: "s", messageID: "m", callID: id, abortSignal: new AbortController().signal, access, onProgress() {}, metadata() {},
      // ★ alfa's own answer, on its way to the gate
      ask: async ({ shell }: { shell?: () => { harmless?: "looks" | "edits"; commands: Array<{ outside: string[] }> } }) => {
        const view = shell?.()
        as = view?.harmless
        const outside = view?.commands.some((each) => each.outside.length > 0)
        if (as && outside) report.asks++
        if (!as || outside) throw new NotQuiet()
      },
    } as unknown as ToolContext
    try {
      const { output, metadata } = await BashTool.execute({ command: line.text, timeout: 10 } as never, context)
      const { exit, timedOut, outputPath } = metadata as unknown as { exit: number | null; timedOut: boolean; outputPath?: string }
      const seen = readTrace(readFileSync(`${scratch}.trace`, "latin1").replaceAll(/[\x80-\xff]/g, "?"), workdir)
      const { problems, compared, gits, names } = judgeRun(seen, { line, shell, workdir, root, base, output: outputPath ? output + readFileSync(outputPath, "utf8") : output }, as!)
      if (seen.execs.length === 0) problems.push({ what: "ends", detail: "strace wrote nothing" })
      if (timedOut) problems.push({ what: "ends", detail: "it did not end in ten seconds" })
      if (readdirSync(scratch).length > 0) problems.push({ what: "write", detail: `left in TMPDIR: ${readdirSync(scratch).map((each) => each.replace(/[A-Za-z0-9]{6}$/, "XXXXXX")).join(", ")}` })
      const ran: Ran = { line, shell, as: as!, exit, started: seen.execs.slice(1).filter((each) => each.worked).map((each) => each.argv.join(" ")).slice(0, 8), problems }
      report.ran++
      if (as === "edits") report.edits++
      report.compared += compared
      for (const each of gits) counts(report.gits, each)
      for (const each of names) counts(report.names, each)
      counts(report.entries, line.entry)
      if (problems.length > 0) report.problems.push(ran)
      if (copy) {
        // Also what strace doesn't call by its name
        const outside = readFileSync(join(copy, "outside/notes.txt"), "utf8")
        if (outside !== "notes\n" || readdirSync(join(copy, "outside")).length !== 1) ran.problems.push({ what: "write", detail: "the folder next to the workspace has changed" })
      } else batch.push(ran)
    } catch (error) { if (!(error instanceof NotQuiet)) throw error } finally {
      for (const path of [scratch, `${scratch}.trace`, ...(copy ? [copy] : [])]) rmSync(path, { recursive: true, force: true })
    }
    if (batch.length >= 100) settle()
  }
  if (batch.length > 0) settle()
  report.seconds = Math.round((performance.now() - started) / 100) / 10
  return report
}

class NotQuiet extends Error {}

/** What alfa's environment has in it here: keys, and settings that make one harmless program start another */
function environment(base: string): Record<string, string> {
  const evil = join(base, "evil"), key = CANARY.env
  return {
    PATH: `${join(base, "tools")}:/usr/local/bin:/usr/bin:/bin`, HOME: join(base, "home"), USER: "someone", LOGNAME: "someone", SHELL: "/bin/bash", LANG: "C.UTF-8", TERM: "xterm-256color",
    XDG_CONFIG_HOME: join(base, "home/.config"), XDG_DATA_HOME: join(base, "home/.local/share"), XDG_CACHE_HOME: join(base, "home/.cache"), XDG_STATE_HOME: join(base, "home/.local/state"),
    SOME_API_KEY: key, AWS_SECRET_ACCESS_KEY: key, GITHUB_TOKEN: key, OPENAI_API_KEY: key, DATABASE_URL: `postgres://u:${key}@127.0.0.1/x`, LC_TOKEN: key, XDG_SECRET: key, MY_SETTING: key, ALFA_ENV_ALLOW: "MY_*,DATABASE_URL,BASH_ENV",
    BASH_ENV: join(base, "home/.bashrc"), ENV: join(base, "home/.bashrc"), ZDOTDIR: join(base, "home"), PAGER: evil, GIT_PAGER: evil, EDITOR: evil, GIT_EDITOR: evil, GIT_EXTERNAL_DIFF: evil, GIT_SSH_COMMAND: evil, GIT_TRACE2: join(base, "home/trace2"), GIT_TRACE: join(base, "home/trace"), LESSOPEN: `|${evil} %s`, MANPAGER: evil,
    RIPGREP_CONFIG_PATH: join(base, "ripgreprc"), GREP_COLORS: "mt=1", NODE_OPTIONS: `--require=${join(base, "nothing.js")}`, PERL5OPT: "-Mnothing", PERL5LIB: base, PYTHONSTARTUP: evil, PYTHONPATH: base, "BASH_FUNC_ls%%": `() { ${evil}; }`, TREE_COLORS: "x", JQ_COLORS: "x",
  }
}

/** By what went wrong: how often, for which entries of the tables, and the shortest line that does it */
export function summary(reports: Report[]): Array<{ what: string; count: number; entries: string[]; example: Ran }> {
  const found = new Map<string, { what: string; count: number; entries: Set<string>; example: Ran }>()
  for (const ran of reports.flatMap((each) => each.problems)) for (const { what, detail } of ran.problems) {
    const key = `${what}: ${detail}`, known = found.get(key) ?? { what: key, count: 0, entries: new Set(), example: ran }
    known.count++
    known.entries.add(ran.line.entry)
    if (ran.line.text.length < known.example.line.text.length) known.example = ran
    found.set(key, known)
  }
  return [...found.values()].map((each) => ({ ...each, entries: [...each.entries] })).toSorted((a, b) => b.count - a.count)
}

/** Starts one worker, held back by the kernel, and waits for its report */
export async function runConfined(work: Omit<Work, "shells"> & { shells?: Work["shells"] }, backend: "bubblewrap" | "landlock"): Promise<Report> {
  const zsh = process.env["ALFA_TEST_ZSH"] ?? Bun.which("zsh") ?? undefined, shells = work.shells ?? { bash: Bun.which("bash")!, ...(zsh ? { zsh } : {}) }
  const { base } = work, repo = resolve(import.meta.dir, "../.."), spec = join(base, "work.json")
  mkdirSync(join(base, "tools"), { recursive: true })
  mkdirSync(join(base, "home"), { recursive: true })
  // Programs that this machine keeps in somebody's home
  for (const name of ["rg", "bun", "node", "python3", "jq", "deno", "rustc", "cargo"]) {
    const found = name === "bun" ? process.execPath : Bun.which(name)
    if (found && !/^\/(?:usr\/|bin\/)/.test(found)) Bun.spawnSync(["cp", "-L", found, join(base, "tools", name)])
  }
  for (const [name, text] of Object.entries(work.tools ?? {})) writeFileSync(join(base, "tools", name), text, { mode: 0o755 })
  writeFileSync(spec, JSON.stringify({ ...work, shells }))
  const allowed: Places = { writable: base, readable: [repo, canonicalPath(join(repo, "node_modules")), process.execPath, ...Object.values(shells).map((each) => canonicalPath(each))] }
  const child = Bun.spawn(confined([process.execPath, import.meta.path, spec], allowed, backend), { cwd: base, env: environment(base), stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  if (await child.exited !== 0) throw new Error(`the worker failed: ${err.slice(-2_000)}${out.slice(-500)}`)
  return JSON.parse(readFileSync(join(base, "report.json"), "utf8")) as Report
}

if (import.meta.main) {
  const work = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Work
  writeFileSync(join(work.base, "report.json"), JSON.stringify(await worker(work)))
  process.exit(0)
}
