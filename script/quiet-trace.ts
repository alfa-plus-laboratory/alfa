/**
 * Runs every line that test/helpers/quiet-lines.ts makes from the tables of
 * permission/options.ts, as far as alfa lets it through without a question, and reports what
 * did more than look. The test of the same name takes a few hundred of them.
 *
 *   bun script/quiet-trace.ts --out <dir> [--of 60] [--from 0] [--rounds 1] [--jobs 6] [--only <regexp>] [--huge]
 *
 * The lines are cut into `--of` parts, always the same ones; a round runs the next `--jobs`
 * of them side by side. Without `--rounds` it goes on to the last part, so a long run can be
 * cut into pieces of any length. Needs strace, and `ALFA_TEST_ZSH` if zsh is not in PATH.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { confinement } from "../test/helpers/confine.ts"
import { runConfined, summary, type Report } from "../test/helpers/traced.ts"

const { values } = parseArgs({ options: { out: { type: "string" }, of: { type: "string", default: "60" }, from: { type: "string", default: "0" }, rounds: { type: "string" }, jobs: { type: "string", default: "6" }, only: { type: "string" }, seconds: { type: "string", default: "600" }, huge: { type: "boolean" }, show: { type: "boolean" } } })
const backend = confinement(), of = Number(values.of), jobs = Number(values.jobs)
if (!backend) throw new Error("Neither bubblewrap nor Landlock can hold a program back on this machine, so nothing runs.")
if (!Bun.which("strace")) throw new Error("strace is not installed.")
const out = values.out ?? mkdtempSync(join(tmpdir(), "alfa-quiet-trace-"))
mkdirSync(out, { recursive: true })

const last = values.show ? 0 : Math.min(of, Number(values.from) + jobs * Number(values.rounds ?? Infinity))
for (let part = Number(values.from); part < last; part += jobs) {
  await Promise.all(Array.from({ length: Math.min(jobs, last - part) }, async (_, index) => {
    const base = mkdtempSync(join(out, "run-"))
    try {
      const report = await runConfined({ base, part: part + index, of, seconds: Number(values.seconds), huge: values.huge === true, ...(values.only ? { only: values.only } : {}) }, backend)
      writeFileSync(join(out, `part-${part + index}.json`), JSON.stringify(report))
    } finally { rmSync(base, { recursive: true, force: true }) }
  }))
}

const reports = readdirSync(out).filter((name) => /^part-\d+\.json$/.test(name)).map((name) => JSON.parse(readFileSync(join(out, name), "utf8")) as Report)
const sum = (key: "tried" | "asks" | "ran" | "edits" | "compared") => reports.reduce((total, each) => total + each[key], 0)
console.log(`${backend}; ${reports.length} of ${of} parts: ${sum("tried")} lines tried, ${sum("ran")} ran without a question (${sum("edits")} as edits), ${sum("asks")} ask for a file outside, ${sum("compared")} programs compared word by word, ${new Set(reports.flatMap((each) => Object.keys(each.entries))).size} entries`)
for (const [what, key] of [["git started by git", "gits"], ["asked this machine for names of users", "names"]] as const) {
  const counts = new Map<string, number>()
  for (const [name, count] of reports.flatMap((each) => Object.entries(each[key]))) counts.set(name, (counts.get(name) ?? 0) + count)
  console.log(`${what}: ${[...counts].map(([name, count]) => `${name} ${count}`).join(", ") || "never"}`)
}
for (const { what, count, entries, example } of summary(reports)) console.log(`${String(count).padStart(6)}  ${what.slice(0, 200)}\n        ${entries.length} entries: ${entries.slice(0, 6).join(", ")}\n        ${example.shell} in ${example.line.place}, LANG=${example.line.locale}: ${JSON.stringify(example.line.text)}`)
