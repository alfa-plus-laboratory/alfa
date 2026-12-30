/**
 * Step limit.
 *
 * This isn't the safety valve against "running amok" — the permission layer is. What it
 * guards against is **silent infinite loops**: the model editing the same file over and
 * over, grepping for the same word over and over; every step is legitimate, and
 * together they burn money.
 *
 * What happens at the limit matters: **not a hard cut-off**, but one last turn, with the
 * tools switched off (toolChoice: 'none') and the text below injected, so that it
 * reports its progress in plain text.
 * With a hard cut-off, the user sees a session broken off halfway, with no idea how far
 * the model got or what's still missing.
 */
import { note } from "./note.ts"

export const MAX_STEPS = 100

const NO_MORE_CALLS = "and no more tool calls will run in it"
export const isMaxStepsNote = (text: string): boolean => text.includes(NO_MORE_CALLS)

/**
 * A message at the end of the conversation, not a part of the system prompt: system text and
 * tool list stay as they were, and with them the server's cache of the whole history.
 */
export const maxStepsPrompt = (limit: number): string => note(
  `This turn has used all of its ${limit} steps, ${NO_MORE_CALLS}. End it with a message: what is done, what is left unfinished and where you stopped, and the next step. The work can go on from there in the next turn.`,
)
