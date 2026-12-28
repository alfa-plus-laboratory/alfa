/**
 * Roughly how many tokens a text is. The one place that guesses it: the gauge, the caps on
 * tool results and the room left for a reply all have to mean the same by a token.
 *
 * No tokenizer. A real one means swapping tables per model, and the question is only how much
 * room is left. The numbers are what the vocabularies of Qwen 3 and of current GPT models
 * come to: 3.6 characters of prose per token, 3.1 of code with line numbers and command
 * output, and 0.8 tokens for each Han, kana, Hangul or full-width character in text that has
 * Latin words in between. Counted as a whole token each, as in older vocabularies, a Chinese
 * page that fits a small window was taken for one that doesn't.
 *
 * What the server counted wins wherever there is a count (ServerFacts.tokenRatio).
 */
export const PROSE_CHARS = 3.6
export const DENSE_CHARS = 3.1
const PER_WIDE = 0.8

/** Two ranges that hold little else, and the ideographs outside the basic plane */
const WIDE = /[\u2e80-\ud7ff\uf900-\uffef]|[\ud840-\ud8bf][\udc00-\udfff]/g

export function estimateTokens(text: string, perToken = PROSE_CHARS): number {
  const wide = text.match(WIDE) ?? []
  return Math.ceil(wide.length * PER_WIDE + (text.length - wide.join("").length) / perToken)
}
