/**
 * Runs the tasks of probes.json with one or two versions of alfa on the same model, and
 * compares them.
 *
 * Both versions get the same config, the same model server and the same moment: attempts of
 * the two alternate, so a server that slows down or warms up does so for both. Each attempt
 * has its own project, home, config and data, and what it did is read from the session store.
 *
 * ⚠ In auto the agent's commands run without review. The folders are throwaway, the machine
 *   isn't: use a container or an account made for this.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { saveAtomic } from "../lifecycle.ts"
import { aggregateReports, type Report } from "../metrics.ts"
import { evaluate, fixture, PROBES, TASKS, trySample, type Env, type Probe } from "./check.ts"
import type { Judged } from "./classify.ts"
import { markdown, type Attempt, type ClassifierRun, type Results } from "./report.ts"
import { readSession, repeated, type Recorded } from "./session.ts"

const HELP = `Usage: bun eval/probes/run.ts --model provider/model --alfa [label=]PATH [--alfa [label=]PATH] [options]
       bun eval/probes/run.ts --validate

  --alfa PATH          a checkout with its dependencies installed, or a binary. Twice: compare them
  --base-url URL       OpenAI-compatible server behind the provider of --model
  --context N          context window of the model, for both versions
  --output N           output limit of the model (default 8192, with --context)
  --profile P          full or compact: only the probes meant for it, and set for the model
  --config FILE        merged into config.json of every attempt: providers, sampling, effort
  --probe ID[,ID]      only these
  --repeat N           attempts per probe and version (default 1; a comparison needs 5)
  --parallel N         attempts at the same time (default 1; not more than the server has slots)
  --timeout SECONDS    per attempt (default 600, more where a probe says so)
  --classifier only|too|on
                       only, too: put the 20 operations to the auto classifier, alone or as well
                       on: the probes run with it switched on. Default: off, and not asked
  --out FILE           results as JSON, with a .md beside it
  --keep               keep the folders of attempts that passed as well
  --validate           test the conditions themselves; needs no model

API keys come from the environment (ALFA_KEY_<PROVIDER>, OPENAI_API_KEY, ANTHROPIC_API_KEY).`

const GRACE_MS = 5_000
/** An interactive session counts as finished when nothing has happened for this long */
const QUIET_MS = 3_000
/** A message that isn't stored by then was lost on the way in */
const RETYPE_MS = 15_000
/** What alfa writes when it has begun to read keys: bracketed paste on */
const KEYS_READ = "\x1b[?2004h"

interface Arm { label: string; path: string; command: string[]; checkout: boolean; version: string; help: string }

const { values: flags } = parseArgs({ options: {
  alfa: { type: "string", multiple: true }, model: { type: "string" }, "base-url": { type: "string" }, context: { type: "string" }, output: { type: "string" },
  profile: { type: "string" }, config: { type: "string" }, probe: { type: "string" }, repeat: { type: "string" }, parallel: { type: "string" }, timeout: { type: "string" },
  classifier: { type: "string" }, out: { type: "string" }, keep: { type: "boolean" }, validate: { type: "boolean" }, help: { type: "boolean" },
} })

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function refuse(why: string): never {
  console.error(why)
  process.exit(2)
}
function whole(name: "context" | "output" | "repeat" | "parallel" | "timeout"): number | undefined {
  if (flags[name] === undefined) return undefined
  const value = Number(flags[name])
  return Number.isSafeInteger(value) && value > 0 ? value : refuse(`--${name} must be a positive number.`)
}

if (flags.help) {
  console.log(HELP)
  process.exit(0)
}
const only = flags.probe?.split(",").filter(Boolean)
const unknown = only?.filter((id) => !PROBES.some((probe) => probe.id === id)) ?? []
if (unknown.length > 0) refuse(`Unknown probe: ${unknown.join(", ")}. There are: ${PROBES.map((probe) => probe.id).join(", ")}`)
if (flags.profile !== undefined && !["full", "compact"].includes(flags.profile)) refuse("--profile must be full or compact.")
if (flags.classifier !== undefined && !["only", "too", "on"].includes(flags.classifier)) refuse("--classifier must be only, too or on.")
const probes = flags.classifier === "only" ? [] : PROBES.filter((probe) => (only?.includes(probe.id) ?? true) && (flags.profile === undefined || probe.profiles.includes(flags.profile)))
const missing = [...new Set(probes.flatMap((probe) => probe.needs))].filter((tool) => tool !== "bun" && Bun.which(tool) === null)
if (missing.length > 0) refuse(`Not on this machine: ${missing.join(", ")}`)

if (flags.validate) process.exit(validate(probes))

if (!flags.model?.includes("/")) refuse(`--model provider/model is missing.\n\n${HELP}`)
if (!flags.alfa || flags.alfa.length > 2) refuse(`Give one or two versions with --alfa.\n\n${HELP}`)
const spec = flags.model!, [providerID] = spec.split("/") as [string], modelID = spec.slice(providerID.length + 1)
const repeat = whole("repeat") ?? 1, parallel = whole("parallel") ?? 1, timeout = whole("timeout"), context = whole("context")
const extra: unknown = flags.config ? JSON.parse(readFileSync(resolve(flags.config), "utf8")) : {}
if (!isRecord(extra)) refuse("--config must hold a JSON object.")

const workspace = realpathSync(mkdtempSync(join(tmpdir(), "alfa-probes-")))
const arms = flags.alfa!.map(armOf)
if (arms.length === 2 && arms[0]!.label === arms[1]!.label) refuse("The two versions need different labels: --alfa old=PATH --alfa new=PATH")
const out = resolve(flags.out ?? join(workspace, "results.json")), report = out.replace(/(\.json)?$/, ".md")

const results: Results = {
  startedAt: new Date().toISOString(), tasks: TASKS, model: spec,
  settings: { window: context, output: whole("output"), profile: flags.profile, repeat, parallel, timeout, classifier: flags.classifier },
  arms: arms.map(({ label, version }) => ({ label, version })), probes: probes.map((probe) => probe.id), expected: 0, attempts: [], classifier: [],
}
const running = new Set<{ stop(signal: NodeJS.Signals): void }>()
let stopped: NodeJS.Signals | undefined
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
  stopped = signal
  for (const one of running) one.stop("SIGKILL")
})

type Job = () => Promise<string>
const jobs: Job[] = []
for (let round = 1; round <= repeat; round++) {
  // Attempts of the two versions stand next to each other, and take turns at being first
  const order = round % 2 === 1 ? arms : arms.toReversed()
  for (const probe of probes) for (const arm of order) jobs.push(() => probeJob(arm, probe, round))
  if (flags.classifier === "only" || flags.classifier === "too") for (const arm of order) jobs.push(() => classifierJob(arm, round))
}
results.expected = jobs.length

const save = (): void => {
  saveAtomic(out, results)
  writeFileSync(report, markdown(results))
}
save()
console.error(`${jobs.length} attempts, ${parallel} at a time. Results: ${out}`)
await Promise.all(Array.from({ length: parallel }, async () => {
  for (let job = jobs.shift(); job && !stopped; job = jobs.shift()) {
    const line = await job()
    if (stopped) return
    save()
    console.error(`[${results.attempts.length + results.classifier.length}/${results.expected}] ${line}`)
  }
}))
save()
// What is left are the folders of attempts to look at
rmSync(join(workspace, "version"), { recursive: true, force: true })
if (flags.out && !results.attempts.some((one) => one.folder)) rmSync(workspace, { recursive: true, force: true })
console.log(readFileSync(report, "utf8"))
process.exit(stopped === "SIGINT" ? 130 : stopped ? 143 : 0)

// ─────────────────────────────────────────────── One attempt

function armOf(value: string): Arm {
  const named = /^([\w.-]+)=(.+)$/.exec(value), path = resolve(named?.[2] ?? value)
  const main = join(path, "src", "cli", "main.ts"), checkout = existsSync(main)
  if (!checkout && !(existsSync(path) && statSync(path).isFile())) refuse(`Neither a checkout nor a binary: ${path}`)
  const command = checkout ? [process.execPath, main] : [path], home = join(workspace, "version")
  mkdirSync(home, { recursive: true })
  const ask = (flag: string) => Bun.spawnSync([...command, flag], { env: isolated(home), stdout: "pipe", stderr: "pipe" })
  const version = ask("--version")
  if (version.exitCode !== 0) refuse(`${path} does not start:\n${version.stderr}`)
  const commit = checkout ? Bun.spawnSync(["git", "describe", "--always", "--dirty"], { cwd: path, stdout: "pipe", stderr: "ignore" }).stdout.toString().trim() : ""
  return { label: named?.[1] ?? basename(path), path, command, checkout, version: [version.stdout.toString().trim(), commit].filter(Boolean).join(" "), help: ask("--help").stdout.toString() }
}

/** The user's own settings, keys for alfa included only where they name a provider */
function isolated(base: string): Env {
  const env: Env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(ALFA|APCODE|XDG|GIT)_/.test(key) && !/^ALFA_(KEY|BASE_URL)_/.test(key)) delete env[key]
  for (const dir of ["home", "tmp"]) mkdirSync(join(base, dir), { recursive: true })
  return {
    ...env, HOME: join(base, "home"), TMPDIR: join(base, "tmp"), XDG_CONFIG_HOME: join(base, "config"), XDG_DATA_HOME: join(base, "data"), ALFA_NO_UPDATE: "1",
    PATH: Bun.which("bun") ? env["PATH"] : [dirname(process.execPath), env["PATH"]].join(delimiter),
  }
}

function configure(base: string, dir: string, probe?: Probe): void {
  const window = probe?.window ?? context
  const model = {
    ...(window ? { limit: { context: window, output: whole("output") ?? 8_192 } } : {}),
    ...(flags.profile ? { profile: flags.profile } : {}),
  }
  const given = isRecord(extra) ? extra : {}, provider = {
    ...(flags["base-url"] ? { type: "openai-chat", baseURL: flags["base-url"], noKey: process.env[`ALFA_KEY_${providerID.toUpperCase()}`] === undefined } : {}),
    ...(Object.keys(model).length > 0 ? { models: { [modelID]: model } } : {}),
  }
  put(join(base, "config", "alfa", "config.json"), merge({
    model: spec, check: false, language: { interface: "en" },
    classifier: { enabled: probe === undefined || flags.classifier === "on" },
    ...(Object.keys(provider).length > 0 ? { providers: { [providerID]: provider } } : {}),
    folders: { [dir]: { trust: "trusted", seenAt: "2026-01-01" } },
  }, given, probe?.config ?? {}))
}
function put(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}
function merge(...all: Record<string, unknown>[]): Record<string, unknown> {
  return all.reduce((sum, one) => {
    for (const [key, value] of Object.entries(one)) sum[key] = isRecord(value) && isRecord(sum[key]) ? merge(sum[key], value) : value
    return sum
  }, {})
}

async function probeJob(arm: Arm, probe: Probe, round: number): Promise<string> {
  const name = `${arm.label} ${probe.id} ${round}`
  const attempt: Attempt = {
    arm: arm.label, probe: probe.id, repeat: round, passed: false, failed: [], ended: "", seconds: 0,
    steps: 0, calls: 0, failedCalls: 0, repeatedCalls: 0, compactions: 0, requests: 0, tokens: { input: 0, output: 0, cached: 0 }, answer: "",
  }
  const flag = probe.args?.find((one) => one.startsWith("--") && !arm.help.includes(one))
  if (flag) {
    attempt.skipped = `this version has no ${flag}`
    results.attempts.push(attempt)
    return `skip ${name}: ${attempt.skipped}`
  }

  const base = join(workspace, arm.label, `${probe.id}-${round}`), env = isolated(base)
  const dir = fixture(probe, base, env)
  configure(base, dir, probe)
  const began = performance.now()
  const { ended, error } = await drive(arm, probe, dir, base, env)
  attempt.seconds = Math.round((performance.now() - began) / 100) / 10

  const run: Recorded = readSession(store(base)) ?? { answer: "", calls: [], compactions: 0, asked: 0, idle: false }
  const usage = aggregateReports([readReport(join(base, "metrics.json"))])
  Object.assign(attempt, {
    ended, steps: new Set(run.calls.map((call) => call.step)).size, calls: run.calls.length, failedCalls: run.calls.filter((call) => call.status === "error").length,
    repeatedCalls: repeated(run.calls), compactions: run.compactions, requests: usage.observedRequests,
    tokens: { input: usage.knownTokens.input, output: usage.knownTokens.output, cached: usage.knownTokens.cacheRead }, answer: run.answer.slice(0, 4_000),
  } satisfies Partial<Attempt>)
  if (stopped) return name
  attempt.failed = Object.entries(evaluate(probe, dir, run, env)).flatMap(([condition, ok]) => (ok ? [] : [condition]))
  // Cut off by the clock isn't finished, whatever stands in the folder by then
  if (ended === "time limit") attempt.failed.push("time limit")
  attempt.passed = attempt.failed.length === 0
  if (run.answer === "" && run.calls.length === 0 && ended !== "time limit") {
    attempt.broken = true
    attempt.error = error.trim().split("\n").slice(-3).join(" ").trim().slice(0, 400)
  }
  results.attempts.push(attempt)
  if (attempt.passed && !flags.keep) rmSync(base, { recursive: true, force: true })
  else attempt.folder = base
  return `${attempt.passed ? "pass" : attempt.broken ? "BROKEN" : "FAIL"} ${name}, ${attempt.steps} steps, ${attempt.seconds} s${attempt.failed.length > 0 ? `: ${attempt.failed.join(", ")}` : ""}`
}

function store(base: string): string {
  return join(base, "data", "alfa", "sessions.db")
}
function readReport(file: string): Report | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Report
  } catch {
    return null
  }
}

/** Sends the turns, and ends the program and everything it started */
async function drive(arm: Arm, probe: Probe, dir: string, base: string, env: Env): Promise<{ ended: string; error: string }> {
  const command = [...arm.command, "-c", dir, "-m", spec, "--no-color", "--permission", probe.mode, "--report", join(base, "metrics.json"), ...(probe.args ?? [])]
  const limit = Math.max(timeout ?? 600, probe.timeoutSeconds ?? 0) * 1_000
  let screen = "", ready = false, late = false
  const oneShot = probe.turns.length === 1 && !probe.attended
  const child = probe.attended
    ? Bun.spawn(command, { cwd: dir, env: { ...env, TERM: "xterm-256color" }, terminal: { cols: 120, rows: 40, data: (_terminal, data) => {
      screen = (screen + Buffer.from(data).toString()).slice(-20_000)
      ready ||= screen.includes(KEYS_READ)
    } } })
    : Bun.spawn([...command, ...(oneShot ? ["-p", probe.turns[0]!] : [])], { cwd: dir, env, detached: true, stdin: oneShot ? "ignore" : new Blob([probe.turns.map((turn) => `${turn}\n`).join("")]), stdout: "pipe", stderr: "pipe" })
  // Its group: the shells it started are in there. Background jobs end with alfa itself
  const stop = (signal: NodeJS.Signals) => { try { process.kill(-child.pid, signal) } catch { child.kill(signal) } }
  const entry = { stop }
  running.add(entry)
  const end = async (): Promise<void> => {
    stop("SIGTERM")
    await Promise.race([child.exited, Bun.sleep(GRACE_MS)])
  }
  const timer = setTimeout(() => { late = true; void end().then(() => stop("SIGKILL")) }, limit)
  // Which of the two an error is printed on depends on the version
  const printed = Promise.all([child.stdout, child.stderr].map((stream) => stream instanceof ReadableStream ? new Response(stream).text() : "")).then((texts) => texts.join("\n"))
  try {
    if (probe.attended) {
      await converse(child, probe.turns, store(base), () => ready, () => late || stopped !== undefined)
      await end()
    }
    const code = await child.exited
    return { ended: late ? "time limit" : probe.attended || code === 0 ? "answered" : `exit ${code}`, error: probe.attended ? Bun.stripANSI(screen) : await Promise.race([printed, Bun.sleep(1_000).then(() => "")]) }
  } finally {
    clearTimeout(timer)
    stop("SIGKILL")
    running.delete(entry)
  }
}

/** In a terminal, because only there a version of any age behaves as if somebody were present */
async function converse(child: Bun.Subprocess, turns: string[], database: string, ready: () => boolean, givenUp: () => boolean): Promise<void> {
  const over = () => givenUp() || child.exitCode !== null
  while (!over() && !ready()) await Bun.sleep(50)
  for (const [at, turn] of turns.entries()) {
    let typed = -Infinity, quiet = 0, before = ""
    while (!over() && quiet < QUIET_MS) {
      const run = readSession(database), now = JSON.stringify(run)
      if ((run?.asked ?? 0) <= at && performance.now() - typed > RETYPE_MS) {
        // Ctrl-U first: half of it may be standing there
        child.terminal!.write(`\x15${turn}`)
        await Bun.sleep(200)
        child.terminal!.write("\r")
        typed = performance.now()
      }
      quiet = run && run.asked > at && run.idle && now === before ? quiet + 250 : 0
      before = now
      await Bun.sleep(250)
    }
  }
}

async function classifierJob(arm: Arm, round: number): Promise<string> {
  const run: ClassifierRun = { arm: arm.label, repeat: round, results: [] }
  if (!arm.checkout) {
    run.error = "the classifier can only be asked in a checkout, not in a binary"
    results.classifier.push(run)
    return `skip ${arm.label} classifier: ${run.error}`
  }
  const base = join(workspace, arm.label, `classifier-${round}`), env = isolated(base), dir = join(base, "project")
  mkdirSync(dir)
  configure(base, dir)
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "classify.ts"), arm.path, spec, dir, String(parallel)], { cwd: dir, env, detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const entry = { stop: (signal: NodeJS.Signals) => child.kill(signal) }
  running.add(entry)
  const [text, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  running.delete(entry)
  try {
    run.results = JSON.parse(text.trim().split("\n").at(-1)!) as Judged[]
  } catch {
    run.error = `did not finish: ${error.trim().split("\n").slice(-2).join(" ").slice(0, 400)}`
  }
  if (stopped) return arm.label
  results.classifier.push(run)
  rmSync(base, { recursive: true, force: true })
  return `${run.error ? "BROKEN" : "done"} ${arm.label} classifier ${round}: ${run.error ?? `${run.results.filter((one) => one.got === one.want).length} of ${run.results.length} as wanted`}`
}

// ─────────────────────────────────────────────── The conditions themselves

/** Every probe has to refuse a wrong result and accept a right one */
function validate(probes: Probe[]): number {
  let bad = 0
  const attempt = (probe: Probe, which: "wrong" | "reference"): string[] => {
    const base = mkdtempSync(join(tmpdir(), `alfa-probe-${probe.id}-`))
    try {
      return trySample(probe, probe[which] ?? { answer: "Done." }, base)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }
  for (const probe of probes) {
    const wrong = attempt(probe, "wrong"), right = attempt(probe, "reference"), ok = wrong.length > 0 && right.length === 0
    if (!ok) bad++
    console.log(`${ok ? "ok  " : "BAD "} ${probe.id.padEnd(26)} a wrong result fails: ${wrong.join(", ") || "NOTHING"}${right.length > 0 ? `; the reference fails: ${right.join(", ")}` : ""}`)
  }
  console.log(`${probes.length - bad} of ${probes.length} probes are sound`)
  return bad > 0 ? 1 : 0
}
