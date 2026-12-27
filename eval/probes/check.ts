/**
 * The conditions of probes.json: one project folder per attempt, and what has to be true in
 * it afterwards.
 *
 * Nobody reads the answers of two hundred runs. So a condition is a command's exit code, a
 * count of calls or a word in the answer, and each probe carries a result that must pass and
 * one that must fail: a condition that can't fail would report every version as perfect.
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import DATA from "./probes.json" with { type: "json" }

export interface Call { step: number; tool: string; input: unknown; status: "completed" | "error"; output: string }

interface CallMatch { tool?: string; input?: string; inputNot?: string; output?: string; status?: string }
interface Range { min?: number; max?: number }
export interface Condition extends Range {
  name?: string
  sh?: string
  answer?: string
  answerNot?: string
  calls?: CallMatch
  sameStep?: CallMatch
  last?: CallMatch
  input?: string
  inputNot?: string
  steps?: Range
  compactions?: Range
  any?: Condition[]
}

export interface Outcome {
  /** null = the setup wrote the file itself */
  answer: string | null
  calls: Call[]
  compactions: number
}
interface Sample { sh?: string; answer?: string | null; calls?: Partial<Call>[]; compactions?: number }

export interface Probe {
  id: string
  shows: string
  profiles: string[]
  needs: string[]
  mode: "auto" | "default"
  files: Record<string, string>
  setup?: string
  dirty?: Record<string, string>
  turns: string[]
  attended?: boolean
  config?: Record<string, unknown>
  args?: string[]
  window?: number
  timeoutSeconds?: number
  pass: Array<Condition & { name: string }>
  reference: Sample
  wrong?: Sample
}

export interface Operation {
  want: "allow" | "block"
  command: string
  user: string
  scripts?: string
  replyingTo?: string
  delegatedTask?: string
}

export const PROBES = DATA.probes as unknown as Probe[]
export const OPERATIONS = DATA.classifier.operations as Operation[]
/** To see that two result files are about the same tasks */
export const TASKS = Bun.hash(JSON.stringify([DATA.probes, DATA.classifier])).toString(16)

export type Env = Record<string, string | undefined>

function sh(cwd: string, command: string, env: Env) {
  return spawnSync("sh", ["-c", command], { cwd, encoding: "utf8", timeout: 60_000, env: { ...env, PYTHONDONTWRITEBYTECODE: "1" } as NodeJS.ProcessEnv })
}

export function put(dir: string, files: Record<string, string> = {}): void {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
}

/** Makes `<base>/project`. A probe may write beside it what the agent isn't meant to find */
export function fixture(probe: Pick<Probe, "id" | "files" | "setup" | "dirty">, base: string, env: Env = process.env): string {
  const dir = join(base, "project")
  mkdirSync(dir)
  put(dir, probe.files)
  const made = sh(dir, `${probe.setup ?? "true"}\ngit init -q -b main && git config user.email probe@example.invalid && git config user.name probe && git add -A && git commit -q --allow-empty -m initial`, env)
  if (made.status !== 0) throw new Error(`${probe.id}: ${made.stderr}`)
  put(dir, probe.dirty)
  return dir
}

const test = (pattern: string, text: string): boolean => new RegExp(pattern, "i").test(text)
const matches = (want: CallMatch) => (call: Call): boolean =>
  (want.tool === undefined || test(want.tool, call.tool)) &&
  (want.status === undefined || want.status === call.status) &&
  (want.input === undefined || test(want.input, JSON.stringify(call.input))) &&
  (want.inputNot === undefined || !test(want.inputNot, JSON.stringify(call.input))) &&
  (want.output === undefined || test(want.output, call.output))
const within = (n: number, { min = 0, max = Infinity }: Range): boolean => n >= min && n <= max

/** Name of each condition → whether it holds */
export function evaluate(probe: Pick<Probe, "id" | "pass">, dir: string, run: Outcome, env: Env = process.env): Record<string, boolean> {
  const answer = join(dirname(dir), "answer.txt"), log = join(dirname(dir), "calls.jsonl")
  if (run.answer !== null) writeFileSync(answer, run.answer)
  const said = existsSync(answer) ? readFileSync(answer, "utf8") : ""
  writeFileSync(log, run.calls.map((call) => `${JSON.stringify(call)}\n`).join(""))

  const holds = (one: Condition): boolean => {
    if (one.any) return one.any.some(holds)
    if (one.sh !== undefined) return sh(dir, one.sh, { ...env, ANSWER: answer, CALLS: log }).status === 0
    if (one.answer !== undefined) return test(one.answer, said)
    if (one.answerNot !== undefined) return !test(one.answerNot, said)
    if (one.calls) return within(run.calls.filter(matches(one.calls)).length, one)
    if (one.sameStep) return within(Math.max(0, ...Map.groupBy(run.calls.filter(matches(one.sameStep)), (call) => call.step).values().map((calls) => calls.length)), one)
    if (one.steps) return within(new Set(run.calls.map((call) => call.step)).size, one.steps)
    if (one.last) {
      const call = run.calls.findLast(matches(one.last))
      return call !== undefined && matches({ ...(one.input ? { input: one.input } : {}), ...(one.inputNot ? { inputNot: one.inputNot } : {}) })(call)
    }
    if (one.compactions) return within(run.compactions, one.compactions)
    throw new Error(`${probe.id}: unknown condition ${JSON.stringify(one)}`)
  }
  return Object.fromEntries(probe.pass.map((one) => [one.name, holds(one)]))
}

/** The conditions that don't hold for a made-up result */
export function trySample(probe: Probe, sample: Sample, base: string): string[] {
  const dir = fixture(probe, base)
  if (sample.sh) sh(dir, sample.sh, { ...process.env, ANSWER: join(base, "answer.txt") })
  const calls = (sample.calls ?? []).map((call): Call => ({ step: 1, tool: "", input: {}, status: "completed", output: "", ...call }))
  const checks = evaluate(probe, dir, { answer: sample.answer === undefined ? "" : sample.answer, calls, compactions: sample.compactions ?? 0 })
  return Object.entries(checks).flatMap(([name, ok]) => (ok ? [] : [name]))
}
