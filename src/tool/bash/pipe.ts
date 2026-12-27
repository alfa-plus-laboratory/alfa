/**
 * The exit code of every part of a pipe.
 *
 * `npm test 2>&1 | tail -5` ends with the code of `tail`, so a failed test run came back as
 * a success, in exactly the shape the tool description recommends. `pipefail` is no answer:
 * with it `… | head` reports 141 for a command that did nothing wrong.
 *
 * So the shell is asked: a line behind the command writes PIPESTATUS to a fourth stream,
 * where it can't mix with the output. If the command ends the shell itself (`exit 3`, a
 * syntax error) the line never runs, and the shell's own code is all there is to say.
 */
import type { Shell } from "../../env/shell.ts"
import type { Segment } from "./scan.ts"

export const STATUS_FD = 3
/** Its reader had enough and closed the pipe (128 + SIGPIPE) */
const READER_CLOSED = 141

/** undefined = this shell can't tell, or there is no pipe to tell about */
export function withPipeStatus(command: string, segments: readonly Segment[], shell: Shell): string | undefined {
  if (!shell.detached || !pipelines(command, segments).some((parts) => parts.length > 1)) return undefined
  // An unfinished here-document or a last backslash would take our line for its own
  if (command.includes("<<") || /\\\s*$/.test(command)) return undefined
  // In one assignment, because every command resets both. On a line of its own, so that a
  // comment at the end of the command stays one
  if (shell.label === "bash") return `${command}\n__alfa=($? "\${PIPESTATUS[@]}"); { echo "\${__alfa[@]}" >&${STATUS_FD}; } 2>/dev/null; exit "\${__alfa[0]}"`
  if (shell.label === "zsh") return `${command}\n__alfa=($? $pipestatus); { echo $__alfa >&${STATUS_FD}; } 2>/dev/null; exit $__alfa[1]`
  return undefined
}

/** `1 1 0` → [1, 0]: the first number is $? itself */
export function parsePipeStatus(line: string): number[] {
  const numbers = line.trim().split(/\s+/).map(Number)
  return numbers.length > 2 && numbers.every(Number.isInteger) ? numbers.slice(1) : []
}

/** The commands of the line, those joined by `|` together. [] = the text couldn't be followed */
function pipelines(command: string, segments: readonly Segment[]): string[][] {
  const pipes: string[][] = []
  let at = 0
  for (const { raw } of segments) {
    const start = command.indexOf(raw, at)
    if (start < 0) return []
    if (/^\s*\|&?\s*$/.test(command.slice(at, start)) && pipes.length > 0) pipes.at(-1)!.push(raw)
    else pipes.push([raw])
    at = start + raw.length
  }
  return pipes
}

/**
 * `npm test 1, tail -5 0`, or undefined if the single exit code says it all. The names are
 * left out where more than one pipe of that length could be meant.
 */
export function describePipe(codes: readonly number[], command: string, segments: readonly Segment[]): string | undefined {
  if (!codes.some((code) => code !== 0 && code !== READER_CLOSED)) return undefined
  const candidates = pipelines(command, segments).filter((parts) => parts.length === codes.length)
  const names = candidates.length === 1 ? candidates[0]! : undefined
  return codes
    .flatMap((code, at) => (code === READER_CLOSED ? [] : [names ? `${shorten(names[at]!)} ${code}` : String(code)]))
    .join(", ")
}

function shorten(command: string): string {
  // `npm test 2>&1 1` would read as if the 1 belonged to the command
  const flat = command.replace(/\s+/g, " ").replace(/(?: ?\d*>{1,2}\s?&?[^\s'"]+)+$/, "")
  return flat.length > 40 ? `${flat.slice(0, 39)}…` : flat
}
