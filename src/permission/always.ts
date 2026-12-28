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
import type { ShellCommand, Word } from "../tool/bash/parse.ts"
import { isPlain, plainCommand } from "../tool/bash/scan.ts"
import { ofCommand } from "./auto/floors.ts"
import type { CommandView, ShellView } from "./shell.ts"

/** Somewhere else the same words are about other files */
const ELSEWHERE = /(?:^|[ =])(?:~|\/|(?:[^ ]*\/)?\.\.(?:\/| |$))/
const has = (option: RegExp) => (rest: string): boolean => option.test(rest) || ELSEWHERE.test(rest)

/** The first words → do the others make it another command? */
const PREFIXES: ReadonlyArray<readonly [RegExp, (rest: string) => boolean]> = [
  // Behind `--` stands what the project's own script gets, in front of it are options of npm itself
  [/^(?:npm|pnpm|yarn|bun) (?:test|run (?!\S*(?:deploy|publish|release))[\w:.-]+)(?= |$)/, (rest) => / -/.test(rest.split(/ --(?= |$)/)[0]!) || ELSEWHERE.test(rest)],
  [/^(?:python3? -m )?pytest(?= |$)/, has(/ -(?:[a-zA-Z]*[cop]|-(?:pyargs|override-ini|config-file|import-mode|rootdir|basetemp|pastebin))/)],
  [/^go test(?= |$)/, has(/ --?(?:exec|toolexec|vettool|ldflags|overlay|modfile|C|o)\b/)],
  [/^cargo (?:test|build|check|clippy)(?= |$)/, has(/ (?:-[CZ]|--(?:config|fix|manifest-path|target-dir|artifact-dir|out-dir))/)],
  [/^git add(?= |$)/, () => false],
  // From a file
  [/^git commit(?= |$)/, (rest) => / (?:-[a-zA-Z]*[Ft]|--(?:fil|te|pathspec-from))/.test(rest)],
  // Another word is another target, and `SHELL=./x` another program
  [/^make (?!\S*(?:deploy|publish|release))[\w.-]+(?= |$)/, has(/ (?!-(?:[Bks]+|j\d*|O)(?: |$))/)],
]

/** The rule for a command that is one of those. `CI=1 timeout 60 npm test` is an `npm test` */
function prefixOf(command: ShellCommand): string | undefined {
  const { assignments, words } = plainCommand(command)
  if (assignments.length > 0 || !words.every(isPlain)) return undefined
  const text = words.map((word) => word.text.replaceAll(/\s/g, "_")).join(" ")
  for (const [pattern, isOther] of PREFIXES) {
    const front = pattern.exec(text)?.[0]
    if (front !== undefined) return isOther(text.slice(front.length)) ? undefined : `${front} *`
  }
  return undefined
}

/** Such an ending is the sign of the wider rules */
const exact = (text: string): string | undefined => (text.endsWith(" *") ? undefined : text)

/** The rule for one command of a line. undefined = only the whole line says what it does: something in it shows when it runs, or it reads what the one in front of it writes */
function ruleOf(command: ShellCommand): string | undefined {
  const words = [...command.assignments, ...command.words]
  return prefixOf(command) ?? (command.piped || !words.every((word) => word.literal) ? undefined : exact(words.map((word) => word.raw).join(" ")))
}

/** Was one of these rules stored for it? */
export function isCovered(command: ShellCommand, rules: ReadonlySet<string>): boolean {
  const rule = ruleOf(command)
  return rule !== undefined && rules.has(rule)
}

/** What runs elsewhere, for everybody. docs/terminal.md has this list and that of auto/floors.ts */
const DEPLOYS = /^(?:git push|(?:terraform|tofu|pulumi) (?:apply|destroy|up)|kubectl (?:apply|delete|drain)|helm (?:install|uninstall|upgrade))(?: |$)/
const isGrave = (words: readonly Word[]): boolean => {
  const { harm, reach } = ofCommand(words)
  return harm + reach > 0 || DEPLOYS.test(words.map((word) => word.text).join(" "))
}

/**
 * The rules that an always for these commands of a line stores, every one of them. undefined =
 * there is none to offer: the next time is another decision for what publishes, throws work away
 * or changes what others use.
 */
export function alwaysRules(line: ShellView, commands: readonly CommandView[]): string[] | undefined {
  if (commands.some(({ runs }) => runs.some((run) => run.stages.some(isGrave)))) return undefined
  const rules = new Set(commands.map((each) => ruleOf(each.command)))
  if (!rules.has(undefined)) return [...rules] as string[]
  const whole = exact(line.text.trim())
  return whole === undefined ? undefined : [whole]
}

/** Was it stored by an older version, and covers more than an always does now? */
export const tooWide = (rule: string): boolean => rule.endsWith(" *") && !PREFIXES.some(([pattern]) => pattern.exec(rule)?.[0] === rule.slice(0, -2))
