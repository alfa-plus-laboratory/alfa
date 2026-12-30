/**
 * Who reads what alfa says, and so which commands may be named in it.
 *
 * ★ Errors, notices and texts for the model are written in modules that every front end
 *   shares. "Use /clear" in the panel of a host program sent people to a command that answers
 *   "works in the terminal only", and `-p` has no place to type one at all.
 *
 * A property of the process like its name (env/program.ts): it is known from the command line
 * and never changes.
 */
export type Reader =
  /** Someone at alfa's own prompt, or a script that types there */
  | "prompt"
  /** Someone who started a single run in a shell */
  | "shell"
  /** Another program, and behind it a person who may never have seen a terminal */
  | "program"

let reader: Reader = "prompt"

export function setReader(next: Reader): void {
  reader = next
}

/** `text` names a slash command, `otherwise` says the same without it */
export const atPrompt = <T>(text: T, otherwise: T): T => (reader === "prompt" ? text : otherwise)

/** `text` names a command for a shell */
export const inShell = <T>(text: T, otherwise: T): T => (reader === "program" ? otherwise : text)
