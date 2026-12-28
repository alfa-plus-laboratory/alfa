/**
 * What stands behind `sudo`, `timeout 5` or `sh -c`, for the user's rules about commands.
 *
 * ★ A short list on purpose. A program can start any other in ways its line doesn't show, so no
 *   list of wrappers is ever complete, and the attempt to have one refused ordinary work:
 *   `npx eslint src/docker` was a `docker`. What isn't in here counts by its own name.
 */
import type { ShellCommand, Word } from "../tool/bash/parse.ts"
import { baseName } from "../tool/bash/scan.ts"

const NONE = /^$/
/** They run the command behind their own options. By name: the options whose value is the next word */
const IN_FRONT: Record<string, RegExp> = {
  sudo: /^(?:-[a-zA-Z]*[CDghpRrTtUu]|--(?:chdir|chroot|close-from|command-timeout|group|host|other-user|prompt|role|type|user))$/,
  env: /^(?:-[0iv]*[CuS]|--(?:chdir|split-string|unset))$/,
  nohup: NONE,
  nice: /^(?:-n|--adjustment)$/,
  timeout: /^(?:-[ks]|--(?:kill-after|signal))$/,
  time: /^(?:-[fo]|--(?:format|output))$/,
  stdbuf: /^(?:-[ioe]|--(?:input|output|error))$/,
  command: NONE,
  exec: /^-[cl]*a$/,
  xargs: /^(?:-[0oprtx]*[adEIJLnPRSs]|--(?:arg-file|delimiter|max-args|max-chars|max-lines|max-procs|process-slot-var))$/,
}
const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/

/**
 * The command as it stands, and what is left of it behind each thing in front: for
 * `A=1 sudo rm x` also `sudo rm x` and `rm x`. The last one is the program that does the work.
 */
export function stages({ assignments, words }: ShellCommand): Word[][] {
  const found: Word[][] = []
  let left = [...assignments, ...words]
  while (left.length > 0) {
    found.push(left)
    const [first] = left as [Word, ...Word[]], name = programOf(first) ?? ""
    if (ASSIGNMENT.test(first.raw)) { left = left.slice(1); continue }
    if (!Object.hasOwn(IN_FRONT, name)) break
    // It only tells where the program is
    if (name === "command" && /^-\w*[vV]/.test(left[1]?.text ?? "")) break
    let at = 1
    for (; /^-./.test(left[at]?.text ?? ""); at++) {
      if (left[at]!.text === "--") { at++; break }
      if (IN_FRONT[name]!.test(left[at]!.text)) at++
    }
    // How long
    if (name === "timeout") at++
    left = left.slice(at)
  }
  return found
}

/** Its name without the folder. `$DIR/bin/tool` is told as well, `$TOOL` and `$(which tool)` are not: undefined */
export function programOf(word: Word): string | undefined {
  const last = word.parts.at(-1)
  if (!word.literal && !(last && "text" in last && last.text.includes("/"))) return undefined
  return baseName(word.text) || undefined
}

/** The texts that a shell carries out as commands: behind `-c`, and what `eval` gets */
export function shellTexts([first, ...rest]: readonly Word[]): string[] {
  const name = first && programOf(first)
  if (name === "eval") return written(rest)
  if (!name || !/^(?:ba|z)?sh$/.test(name)) return []
  let isCode = false
  for (let at = 0; at < rest.length; at++) {
    const { text } = rest[at]!
    if (/^[-+]./.test(text)) {
      isCode ||= /^-[a-zA-Z]*c/.test(text)
      // `bash -euo pipefail -c …`
      if (/^[-+][a-zA-Z]*[oO]$/.test(text)) at++
    } else return isCode ? written([rest[at]!]) : []
  }
  return []
}

/** Nothing if all of it shows only when it runs, as in `eval "$(ssh-agent)"` */
const written = (words: readonly Word[]): string[] =>
  words.some((word) => word.parts.some((part) => "text" in part && part.text.trim() !== "")) ? [words.map((word) => word.text).join(" ")] : []

