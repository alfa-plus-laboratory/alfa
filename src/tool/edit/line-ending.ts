/**
 * Detecting / restoring line endings and the BOM.
 *
 * Three pitfalls:
 * 1. BOM — the default TextDecoder **swallows** U+FEFF: invisible when read in, lost when
 *    written back, and in a Windows team's repo that turns into a whole-file diff.
 *    { ignoreBOM: true } is a must.
 * 2. Line endings — which line ending the model's oldString/newString use is out of our
 *    control. The strategy: normalize everything to LF for matching, and expand back to
 *    **the file's original style** when writing. In a file that mixes both, a changed part
 *    leaves the other lines as they were (keepLineEndings); a file written whole gets one.
 * 3. **Non-UTF-8** — see decodeWithBomStrict: such a file is refused by everything that
 *    writes it back.
 */

export const BOM = "﻿"

export interface BomSplit {
  text: string
  bom: string
}

/** Strip the leading BOM and return the two separately. */
export function bomSplit(input: string): BomSplit {
  return input.startsWith(BOM) ? { text: input.slice(BOM.length), bom: BOM } : { text: input, bom: "" }
}

export function bomJoin(text: string, bom: string): string {
  if (!bom) return text
  return text.startsWith(BOM) ? text : bom + text
}

export class NotUtf8Error extends Error {
  constructor(display: string) {
    super(
      `Nothing changed: ${display} is not valid UTF-8, and writing it back would destroy every character that could not be read, also in lines this change does not touch. ` +
        `Do not try edit or write again. Change it with a command that knows its encoding, such as python3 with encoding="gbk" or "latin-1", or tell the user that it has to be converted first.`,
    )
    this.name = "NotUtf8Error"
  }
}

/**
 * Decode a file that will be written back; throws if it isn't valid UTF-8.
 *
 * ★ Never lenient, for write as little as for edit. Decoded leniently, every invalid byte
 *   becomes U+FFFD and is stored as that. fs/binary.ts lets Latin-1, Shift-JIS and GBK
 *   through, so the model read replacement characters without knowing; it copies them back
 *   with the rest of the file, and the diff for approval shows them on both sides.
 */
export function decodeWithBomStrict(bytes: Uint8Array, display: string): BomSplit {
  let text: string
  try {
    text = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(bytes)
  } catch {
    throw new NotUtf8Error(display)
  }
  return bomSplit(text)
}

export type LineEnding = "\n" | "\r\n"

/** One vote per file: any CRLF at all means CRLF. */
export function detectLineEnding(content: string): LineEnding {
  return content.includes("\r\n") ? "\r\n" : "\n"
}

/**
 * `next` (LF only) with the line endings of `original`: each line that stayed keeps its own,
 * and new lines get that of the place they are in. One CRLF anywhere used to turn the whole
 * file to CRLF, so a change of one word came out as a diff of every line.
 */
export function keepLineEndings(original: string, next: string): string {
  const ending = detectLineEnding(original)
  if (ending === "\n" || !/(?:^|[^\r])\n/.test(original)) return convertToLineEnding(next, ending)
  const before = original.split("\n"), after = next.split("\n"), most = Math.min(before.length, after.length)
  const plain = (line: string) => line.replace(/\r$/, "")
  let head = 0, tail = 0
  while (head < most && plain(before[head]!) === after[head]) head++
  while (tail < most - head && plain(before.at(-1 - tail)!) === after.at(-1 - tail)) tail++
  const own = (before[head] ?? before[head - 1])!.endsWith("\r") ? "\r" : ""
  const lines = after.map((line, at) => at < head ? before[at]! : at >= after.length - tail ? before[at - after.length + before.length]! : line + own)
  // Behind the last one there is no line break
  lines.push(plain(lines.pop()!))
  return lines.join("\n")
}

export function normalizeLineEndings(content: string): string {
  return content.replaceAll("\r\n", "\n")
}

export function convertToLineEnding(content: string, ending: LineEnding): string {
  const lf = normalizeLineEndings(content)
  return ending === "\n" ? lf : lf.replaceAll("\n", "\r\n")
}
