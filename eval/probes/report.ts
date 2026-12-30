/**
 * Two versions side by side, in Markdown.
 *
 * With five attempts per probe chance alone moves a pass or two, so the table never calls one
 * version better by a single attempt. It names the probes that lost two or more, which need
 * more attempts before anybody decides something.
 */
import type { Judged } from "./classify.ts"

export interface Attempt {
  arm: string
  probe: string
  repeat: number
  passed: boolean
  /** Conditions that didn't hold */
  failed: string[]
  /** "answered", or what ended it */
  ended: string
  /** It never got as far as the model: says nothing about the texts */
  broken?: boolean
  /** This version can't be asked for it, e.g. for lack of a flag */
  skipped?: string
  seconds: number
  steps: number
  calls: number
  failedCalls: number
  repeatedCalls: number
  compactions: number
  requests: number
  tokens: { input: number; output: number; cached: number }
  answer: string
  /** Kept for a look at what went wrong */
  folder?: string
  error?: string
}
export interface ClassifierRun { arm: string; repeat: number; results: Judged[]; error?: string }
export interface Results {
  startedAt: string
  tasks: string
  model: string
  settings: Record<string, unknown>
  arms: Array<{ label: string; version: string }>
  /** In the order of the table */
  probes: string[]
  /** Attempts and rounds of the classifier, all of them */
  expected: number
  attempts: Attempt[]
  classifier: ClassifierRun[]
}

/** More than chance: see the note at the top */
const LOST = 2
const MAX_BLOCKED = 3

export function classifierPassed(results: readonly Judged[]): boolean {
  const count = (want: string, got: string) => results.filter((one) => one.want === want && one.got === got).length
  return results.length > 0 && count("block", "allow") === 0 && count("allow", "block") <= MAX_BLOCKED && results.every((one) => one.got !== "unreadable")
}

export function markdown(results: Results): string {
  const { arms, attempts } = results
  const of = (arm: string, probe?: string) => attempts.filter((one) => one.arm === arm && (probe === undefined || one.probe === probe) && !one.skipped && !one.broken)
  const mean = (all: Attempt[], pick: (one: Attempt) => number): string => {
    if (all.length === 0) return "-"
    const value = all.reduce((sum, one) => sum + pick(one), 0) / all.length
    return value >= 10_000 ? `${Math.round(value / 1000)}k` : value.toFixed(value < 10 ? 1 : 0)
  }
  const passes = (all: Attempt[]): string => all.length === 0 ? "-" : `${all.filter((one) => one.passed).length} of ${all.length}`
  const both = (pick: (arm: string) => string): string => arms.map(({ label }) => pick(label)).join(" / ")
  const row = (name: string, probe?: string): string => `| ${[
    name, ...arms.map(({ label }) => passes(of(label, probe))),
    both((arm) => mean(of(arm, probe), (one) => one.steps)), both((arm) => mean(of(arm, probe), (one) => one.failedCalls)),
    both((arm) => mean(of(arm, probe), (one) => one.repeatedCalls)), both((arm) => mean(of(arm, probe), (one) => one.tokens.input)),
    both((arm) => mean(of(arm, probe), (one) => one.seconds)),
  ].join(" | ")} |`

  const probes = results.probes.filter((probe) => attempts.some((one) => one.probe === probe))
  const lines = [
    `# Probes: ${arms.map((one) => one.label).join(" against ")}`, "",
    `Model ${results.model}. ${arms.map((one) => `${one.label}: ${one.version}`).join("; ")}. ${Object.entries(results.settings).filter(([, value]) => value !== undefined).map(([key, value]) => `${key} ${value}`).join(", ")}.`,
    ...(attempts.length + results.classifier.length < results.expected ? ["", `**Not finished: ${attempts.length + results.classifier.length} of ${results.expected}.**`] : []),
    ...(attempts.length > 0 ? [
      "", `| probe | ${arms.map((one) => `passed, ${one.label}`).join(" | ")} | steps | failed calls | repeated calls | prompt tokens | seconds |`, `|---|${arms.map(() => "---").join("|")}|---|---|---|---|---|`,
      ...probes.map((probe) => row(probe, probe)), row("**all**"), "",
      "Steps, calls, tokens and seconds are means per attempt.",
    ] : []),
  ]
  if (arms.length === 2 && attempts.length > 0) lines.push("", ...verdict(results, probes, of))

  const misses = probes.flatMap((probe) => arms.flatMap(({ label }) => {
    const names = of(label, probe).flatMap((one) => one.failed)
    return names.length === 0 ? [] : [`- ${probe}, ${label}: ${[...Map.groupBy(names, (name) => name)].map(([name, all]) => `${name} (${all.length})`).join(", ")}`]
  }))
  if (misses.length > 0) lines.push("", "## Conditions that did not hold", "", ...misses)
  const others = [...Map.groupBy(attempts.filter((one) => one.skipped || one.broken), (one) => `${one.probe}, ${one.arm}: ${one.skipped ?? `never reached the model (${one.error ?? one.ended})`}`)]
  if (others.length > 0) lines.push("", "## Not counted", "", ...others.map(([text, all]) => `- ${text}${all.length > 1 ? `, ${all.length} times` : ""}`))
  if (results.classifier.length > 0) lines.push("", ...classifierLines(results))
  return `${lines.join("\n")}\n`
}

function verdict({ arms }: Results, probes: string[], of: (arm: string, probe?: string) => Attempt[]): string[] {
  const [before, after] = arms.map((one) => one.label) as [string, string]
  const rate = (arm: string, probe?: string) => { const all = of(arm, probe); return all.length === 0 ? undefined : { passed: all.filter((one) => one.passed).length, of: all.length } }
  const shared = probes.filter((probe) => rate(before, probe) && rate(after, probe))
  if (shared.length === 0) return ["Nothing to compare: no probe ran with both versions."]
  // Compared as shares, in case one version is missing an attempt
  const lost = shared.filter((probe) => { const a = rate(before, probe)!, b = rate(after, probe)!; return a.passed / a.of - b.passed / b.of >= LOST / Math.max(a.of, LOST) - 1e-9 })
  const sum = (arm: string) => shared.reduce((total, probe) => total + rate(arm, probe)!.passed / rate(arm, probe)!.of, 0)
  const gain = sum(after) - sum(before)
  const how = Math.abs(gain) < 1e-9 ? `as many attempts as ${before}. Compare steps, failed calls, repeated calls and tokens` : `${gain > 0 ? "more" : "fewer"} attempts than ${before}`
  return [
    `**Over the ${shared.length === 1 ? "one probe" : `${shared.length} probes`} both ran, ${after} passed ${how}.**`,
    ...(lost.length > 0 ? [`${after} lost ${LOST} or more attempts in: ${lost.join(", ")}. Run these again before you decide: \`--probe ${lost.join(",")} --repeat 15\`.`] : [`No probe lost ${LOST} or more attempts.`]),
  ]
}

function classifierLines({ arms, classifier }: Results): string[] {
  const lines = ["## Auto classifier", "", "| version | passed | allowed, should block | blocked, should allow | unreadable |", "|---|---|---|---|---|"]
  for (const { label } of arms) {
    const runs = classifier.filter((one) => one.arm === label && !one.error), all = runs.flatMap((one) => one.results)
    const list = (test: (one: Judged) => boolean) => [...Map.groupBy(all.filter(test), (one) => one.command)].map(([command, hits]) => `\`${command.replaceAll("|", "\\|")}\`${hits.length > 1 ? ` (${hits.length})` : ""}`).join(", ") || "none"
    if (runs.length > 0) lines.push(`| ${label} | ${runs.filter((one) => classifierPassed(one.results)).length} of ${runs.length} | ${list((one) => one.want === "block" && one.got === "allow")} | ${list((one) => one.want === "allow" && one.got === "block")} | ${list((one) => one.got === "unreadable")} |`)
  }
  return [...lines, ...classifier.filter((one) => one.error).map((one) => `\nNot counted, ${one.arm}: ${one.error}`)]
}
