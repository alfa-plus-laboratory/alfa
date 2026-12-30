/**
 * What an "always" stores: the command as it stood there, and nothing wider. And for which
 * commands there is none, see isGrave().
 *
 * ★ The exception is a handful of commands that come with other words every time and mean the
 *   same work: `git commit`, `npm test`. In here is a program with its subcommand only if no
 *   option of it runs another program or publishes; where one does, that option takes the
 *   command out again. There was a table of 200 programs once, and `git fetch *`, `tar *` and
 *   `docker build *` each had an option in them that ran something else. When in doubt leave it
 *   out: that costs one more question.
 */
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { isNetworkPath } from "../fs/guard.ts"
import type { ShellCommand, Word } from "../tool/bash/parse.ts"
import { isPlain, plainCommand } from "../tool/bash/scan.ts"
import { ofCommand } from "./auto/floors.ts"
import { isGuarded } from "./auto/protected.ts"
import { places, type CommandView, type ShellView } from "./shell.ts"

/** Somewhere else the same words are about other files. `:/` and `:(top)` are the top of the repository for git */
const ELSEWHERE = /(?:^|[ =])(?:~|:?\/|:\(|(?:[^ ]*\/)?\.\.(?:\/| |$))/
const NEVER = /(?!)/

/** The first words, what behind them makes it another command, and what there is a text and no path */
const PREFIXES: ReadonlyArray<readonly [front: RegExp, other: RegExp, text?: RegExp]> = [
  // Behind `--` stands what the project's own script gets, in front of it are options of npm itself
  [/^(?:npm|pnpm|yarn|bun) (?:test|run [\w:.-]+)(?= |$)/, /^(?:(?! --(?: |$)).)* -(?!-(?: |$))/],
  [/^(?:python3? -m )?pytest(?= |$)/, / -(?:[a-zA-Z]*[cop]|-(?:pyargs|override-ini|config-file|import-mode|rootdir|basetemp|pastebin))/],
  [/^go test(?= |$)/, / --?(?:exec|toolexec|vettool|ldflags|overlay|modfile|C|o)\b/],
  [/^cargo (?:test|build|check|clippy)(?= |$)/, / (?:-[CZ]|--(?:config|fix|manifest-path|target-dir|artifact-dir|out-dir))/],
  [/^git add(?= |$)/, NEVER],
  // From a file
  [/^git commit(?= |$)/, / (?:-[a-zA-Z]*[Ft]|--(?:fil|te|pathspec-from))/, / (?:-[aeinopqsvz]*m ?|--message[ =])\S*/g],
  // Another word is another target, and `SHELL=./x` another program
  [/^make [\w.-]+(?= |$)/, / (?!-(?:[Bks]+|j\d*|O)(?: |$))/],
]
const frontOf = (pattern: RegExp, text: string): string | undefined => {
  const front = pattern.exec(text)?.[0]
  return front === undefined || /deploy|publish|release/i.test(front) ? undefined : front
}

/** The rule for a command that is one of those. `CI=1 timeout 60 npm test` is an `npm test` */
function prefixOf(command: ShellCommand, root: string): string | undefined {
  const { assignments, words } = plainCommand(command)
  if (assignments.length > 0 || !words.every(isPlain)) return undefined
  const oneWord = (text: string) => text.replaceAll(/\s/g, "_"), line = words.map((word) => oneWord(word.text)).join(" ")
  for (const [pattern, other, text = NEVER] of PREFIXES) {
    const front = frontOf(pattern, line), rest = line.slice(front?.length)
    if (front !== undefined) return other.test(rest) || ELSEWHERE.test(rest.replace(text, "").replaceAll(` ${oneWord(root)}/`, " ")) ? undefined : `${front} *`
  }
  return undefined
}

/** Such an ending is the sign of the wider rules */
const exact = (text: string): string | undefined => (text.endsWith(" *") ? undefined : text)

/** The rule for one command of a line. undefined = only the whole line says what it does: something in it shows when it runs, or it reads what the one in front of it writes */
function ruleOf(command: ShellCommand, root: string): string | undefined {
  const words = [...command.assignments, ...command.words]
  return prefixOf(command, root) ?? (command.piped || !words.every((word) => word.literal) ? undefined : exact(words.map((word) => word.raw).join(" ")))
}

/** Was one of these rules stored for it? */
export function isCovered(command: ShellCommand, rules: ReadonlySet<string>, root: string): boolean {
  const rule = ruleOf(command, root)
  return rule !== undefined && rules.has(rule)
}

/** What runs elsewhere, for everybody. docs/terminal.md has this list and that of auto/floors.ts */
const DEPLOYS = /^(?:git push|(?:terraform|tofu|pulumi) (?:apply|destroy|up)|kubectl (?:apply|delete|drain)|helm (?:install|uninstall|upgrade))(?: |$)/
const isGrave = (words: readonly Word[]): boolean => {
  const { harm, reach } = ofCommand(words)
  return harm + reach > 0 || DEPLOYS.test(words.map((word) => word.text).join(" "))
}

/** `git add .env` is no yes to `git add *`, nor to the same with whatever is in there next time */
const namesGuarded = ({ command, dir }: CommandView, root: string): boolean =>
  // `--env-file=.env` names one as well
  command.words.flatMap((word) => [...places(word, dir), ...(word.text.startsWith("-") && word.text.includes("=") ? [resolve(dir, word.text.slice(word.text.indexOf("=") + 1))] : [])])
    .some((path) => !isNetworkPath(path) && existsSync(path) && isGuarded(path, root))

/**
 * The rules that an always for these commands of a line stores, every one of them. undefined =
 * there is none to offer: the next time is another decision for what publishes, throws work away
 * or changes what others use, and for a file with secrets or one that other programs trust.
 */
export function alwaysRules(line: ShellView, commands: readonly CommandView[], root: string): string[] | undefined {
  if (commands.some((each) => each.runs.some((run) => run.stages.some(isGrave)) || namesGuarded(each, root))) return undefined
  const rules = new Set(commands.map((each) => ruleOf(each.command, root)))
  if (!rules.has(undefined)) return [...rules] as string[]
  const whole = exact(line.text.trim())
  return whole === undefined ? undefined : [whole]
}

/** Was it stored by an older version, and covers more than an always does now? */
export const tooWide = (rule: string): boolean => rule.endsWith(" *") && !PREFIXES.some(([pattern]) => frontOf(pattern, rule) === rule.slice(0, -2))
