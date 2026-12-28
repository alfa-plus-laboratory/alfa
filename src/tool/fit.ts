/**
 * Cutting text to what one tool result may take of the window.
 *
 * Counted in estimated tokens (util/tokens.ts), not in bytes or characters: by those a
 * Chinese page would be more than twice its share.
 */
import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { DENSE_CHARS, estimateTokens } from "../util/tokens.ts"
import { toolOutputDir } from "../util/xdg.ts"

/** Code with line numbers and command output are denser than prose */
export const resultTokens = (text: string): number => estimateTokens(text, DENSE_CHARS)

export interface Fitted {
  text: string
  /** Lines in `text`, and in all */
  kept: number
  total: number
  /** Not even one line fitted, so it is a piece of that line */
  partLine: boolean
}

/** Whole lines from one end, as many as fit. undefined = everything fits */
export function fitLines(text: string, tokens: number, keep: "start" | "end"): Fitted | undefined {
  if (text.length <= tokens || resultTokens(text) <= tokens) return undefined
  const lines = text.split("\n")
  const order = keep === "start" ? lines : lines.toReversed()
  const taken: string[] = []
  let left = tokens
  for (const line of order) {
    // The line break counts too, or a thousand empty lines cost nothing
    left -= resultTokens(line) + 1 / DENSE_CHARS
    if (left < 0) break
    taken.push(line)
  }
  if (taken.length > 0) {
    return { text: (keep === "start" ? taken : taken.toReversed()).join("\n"), kept: taken.length, total: lines.length, partLine: false }
  }
  // One character per token is the worst case, so this always fits
  const piece = resultTokens(order[0]!.slice(0, tokens * 3)) <= tokens ? tokens * 3 : tokens
  return { text: keep === "start" ? order[0]!.slice(0, piece) : order[0]!.slice(-piece), kept: 1, total: lines.length, partLine: true }
}

/**
 * A file for text the model gets only a part of.
 *
 * ⚠ The name never comes from outside as it is: a call id can be whatever the server made
 *   up, and `../` in one would choose where the file goes. The random part keeps two
 *   sessions, or a server that numbers its calls from 0 each time, out of each other's files.
 */
export function outputFile(name: string): string {
  return join(toolOutputDir(), `${name.replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 60)}_${randomUUID().slice(0, 8)}.log`)
}

/** undefined = it couldn't be written. The result is still worth having without it */
export function saveOutput(name: string, text: string): string | undefined {
  try {
    const file = outputFile(name)
    writeFileSync(file, text, { mode: 0o600 })
    return file
  } catch {
    return undefined
  }
}
