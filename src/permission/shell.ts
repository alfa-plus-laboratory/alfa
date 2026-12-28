/**
 * A shell line for the permission gate: may it run without a review (quiet.ts answers that),
 * and which commands and files does its text name, for the user's rules.
 *
 * ★ The two questions have nothing in common but the text. For the first whatever isn't known is
 *   a no. For the second it is nothing at all: a rule applies where the line plainly says what
 *   the rule is about, and a name that shows only when the line runs says nothing.
 */
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { canonicalPath, within } from "../fs/guard.ts"
import type { ShellCommand, Subshell, Word } from "../tool/bash/parse.ts"
import { harmlessRedirect, scan, type ScanResult } from "../tool/bash/scan.ts"
import type { AskInput } from "../tool/types.ts"
import { expand, follow, isFolder } from "./files.ts"
import { programOf, shellTexts, stages } from "./inside.ts"
import { judge, type Harmless, type MayRead } from "./quiet.ts"
import { filesNamed } from "./touches.ts"

/** One simple command as the rules see it. `sh -c 'a; b'` is three */
export interface Run {
  /** As it stands, and behind each thing in front of it, see inside.ts */
  stages: Word[][]
  /** Which program it is shows only when it runs: `$TOOL x` */
  unknown: boolean
  /** The files it names, where they are for the shell. A link counts under its own name here */
  reads: string[]
  writes: string[]
  /** Those among `writes` that a `>` writes. undefined = which one shows only when it runs */
  redirects: Array<string | undefined>
}

export interface CommandView {
  command: ShellCommand
  /** It needs no review of its own, see quiet.ts */
  harmless: Harmless | undefined
  /** It runs outside the workspace, or nobody can tell where. An approval given here doesn't count for that */
  away: boolean
  runs: Run[]
}

export interface ShellView {
  text: string
  /** False = PowerShell or cmd: the text says nothing to this reader */
  posix: boolean
  scan: ScanResult
  commands: CommandView[]
  /** The line as a whole may run without a review: it only looks, or only that and edits */
  harmless: Harmless | undefined
  /** If not: why, for the model */
  why?: string
  /** Files outside the workspace whose contents a harmless line shows; system files left out */
  outside: string[]
  /** Secret files a search through a folder would come across */
  secrets: string[]
}

const views = new WeakMap<AskInput, { root: string; view: ShellView | undefined }>()

/** Read once per request; undefined when it carries no command */
export function shellView(input: AskInput, root: string, mayRead?: MayRead): ShellView | undefined {
  // The tool runs the line by the same reading that it was let through with
  if (input.shell) return input.shell
  let known = views.get(input)
  if (known?.root !== root) {
    const metadata = input.metadata ?? {}
    // The project check passes its command as the only pattern, without metadata.command
    const text = typeof metadata["command"] === "string" ? metadata["command"] : input.patterns.length === 1 ? input.patterns[0] : undefined
    const workdir = typeof metadata["workdir"] === "string" ? metadata["workdir"] : root
    known = { root, view: text?.trim() ? readShell(text, workdir, root, { posix: metadata["shellPosix"] !== false, mayRead }) : undefined }
    views.set(input, known)
  }
  return known.view
}

/**
 * ★ Never throws: a command that can't be read is one that somebody looks at, not one that fails
 * @param mayRead What the user's rules say about a file it would show, see ToolContext.mayRead
 */
export function readShell(text: string, workdir: string, root: string, { posix = true, mayRead }: { posix?: boolean; mayRead?: MayRead | undefined } = {}): ShellView {
  const line = scan(text), judged = judge(text, workdir, root, mayRead), commands = commandsOf(line, workdir, root)
  // Two readers that don't find the same commands: one of them is wrong
  const agreed = posix && line.complete && judged.commands.length === commands.length
  if (agreed) commands.forEach((each, at) => { each.harmless = judged.commands[at] })
  return {
    text, posix, scan: line, commands, harmless: agreed ? judged.line : undefined,
    ...(judged.why ? { why: judged.why } : {}), outside: judged.outside, secrets: judged.secrets,
  }
}

/** Behind `cd $X`. A name on its own is still that name in there, whatever the folder is */
const SOMEWHERE = "…"
/** A shell in a shell in a shell. Nobody means that */
const MAX_DEPTH = 4

/** Every command of the line, those in loops, groups and substitutions included */
export function commandsOf(line: ScanResult, workdir: string, root: string, depth = 0): CommandView[] {
  const home = canonicalPath(root), dirs = new Map<Subshell | undefined, string>()
  const dirOf = (shell?: Subshell): string => dirs.get(shell) ?? (shell ? dirOf(shell.outer) : workdir)
  return line.commands.map((command) => {
    const dir = dirOf(command.shell), all = stages(command), last = all.at(-1) ?? [], name = last[0] && programOf(last[0])
    const run: Run = { stages: all, unknown: command.words.length > 0 && last.length > 0 && name === undefined, ...filesOf(command, last, dir) }
    const inside = depth < MAX_DEPTH ? shellTexts(last).flatMap((text) => commandsOf(scan(text), dir, root, depth + 1)) : []
    if (name === "cd" || name === "pushd" || name === "popd") dirs.set(command.shell, changed(last, dir) ?? join(root, SOMEWHERE))
    return { command, harmless: undefined, away: dir.startsWith(join(root, SOMEWHERE)) || !within(canonicalPath(dir), home), runs: [run, ...inside.flatMap((each) => each.runs)] }
  })
}

/** The folder behind a `cd`. undefined = can't be told */
function changed([first, ...rest]: readonly Word[], dir: string): string | undefined {
  const words = rest.filter((word) => !/^-./.test(word.text))
  if (words.length === 0) return first?.text === "cd" ? homedir() : undefined
  const [to] = words[0]!.glob || words[0]!.text === "-" ? [] : places(words[0]!, dir)
  return to
}

function filesOf(command: ShellCommand, words: readonly Word[], dir: string): Pick<Run, "reads" | "writes" | "redirects"> {
  const { reads, writes, into } = filesNamed(words), at = (some: readonly Word[]) => some.flatMap((word) => places(word, dir))
  const found = { reads: at(reads), writes: at(writes), redirects: [] as Array<string | undefined> }
  for (const { op, target } of command.redirects.filter((each) => !harmlessRedirect(each))) {
    const files = places(target, dir)
    if (op.includes("<")) found.reads.push(...files)
    if (op.includes(">")) { found.writes.push(...files); found.redirects.push(...(files.length > 0 ? files : [undefined])) }
  }
  for (const place of into ? places(into.place, dir) : []) found.writes.push(place, ...(isFolder(place) ? at(into!.from).map((path) => join(place, basename(path))) : []))
  return found
}

/** Many names are looked through quickly, and all of them are what the shell puts there */
const NAMES = 50_000

/** What a word names: itself, and the files that a wildcard in it finds. Nothing if a part of it shows only when it runs, but for `$HOME` and `$PWD` */
function places(word: Word, dir: string): string[] {
  let text = ""
  for (const part of word.parts) {
    const value = "text" in part ? part.text : "variable" in part ? { HOME: homedir(), PWD: dir }[part.variable] : undefined
    if (value === undefined) return []
    text += value
  }
  if (text === "" || word.tilde === "other") return []
  if (word.tilde === "home") text = homedir() + text.slice(1)
  const found = word.glob ? expand(text, dir, NAMES) : undefined
  return [text, ...(found ?? [])].map((name) => follow(dir, name))
}
