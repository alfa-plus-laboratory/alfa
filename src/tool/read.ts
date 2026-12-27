/**
 * read tool: a file as numbered lines, or the entries of a folder.
 *
 * A read stops at whichever comes first: its number of lines, its bytes, or its share of
 * the window (agent/limits.ts). All three count what the model really gets, so with the
 * line numbers, which are a third on top of source code. Every result ends with one line
 * that says what part this was and where to go on.
 *
 * The file is read as a stream and only the wanted lines are decoded; the rest is counted.
 * A log of 300 MB, or one line of 30 MB, must neither fill the memory nor take seconds.
 */
import { z } from "zod"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"
import { authorizePath } from "../fs/guard.ts"
import { imageType, isBinaryFile } from "../fs/binary.ts"
import { noteRead, type SeenLines } from "../fs/freshness.ts"
import { workspacePattern } from "../permission/pattern.ts"
import { resultTokens } from "./fit.ts"
import { limitsOf } from "./present.ts"
import { inspectLocalText } from "./untrusted.ts"
import type { ToolContext, ToolDef, ToolResult, ToolSetup } from "./types.ts"

const MAX_LINE_LENGTH = 2000
const IMAGE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|avif|ico)$/i
/** 5 MB as base64, the tightest limit any provider has for one image */
const MAX_IMAGE_BYTES = 3_750_000
/** For the last line and what the registry may still add */
const FOOTER_TOKENS = 60

const describeLimit = (setup?: ToolSetup) => limitsOf(setup ?? {}).read.lines

const Parameters = z.object({
  filePath: z.string().describe("File or folder, absolute or relative to the workspace"),
  offset: z.number().int().min(1).optional().describe("First line to read, counted from 1"),
  limit: z.number().int().min(1).optional().describe("How many lines to read"),
})

type Args = z.infer<typeof Parameters>

export const ReadTool: ToolDef<Args> = {
  id: "read",
  description: (setup) => {
    const { lines, bytes } = limitsOf(setup ?? {}).read
    return `Reads a text file, or lists a folder.

- Read enough to understand what you will change: a file of ordinary size as a whole, a very large one in the range around what grep found. A small window hides what an edit will break.
- Up to ${lines} lines or ${Math.round(bytes / 1024)} KB come back. The last line says whether the file ended and which offset continues it.
- Lines come back as \`12: text\`. The number, the colon and the space are not in the file, so leave them out of \`edit\`.
- Folders end in "/". Binary files are refused. An image the user attached is already in their message: look at it there.`
  },
  parameters: Parameters,
  compact: {
    description: "Reads part of a file, or lists a folder. Lines come back as `12: text`; the `12: ` is not in the file. The last line says how to read on.",
    parameters: (setup) => z.object({
      filePath: z.string(),
      offset: z.number().int().optional().describe("First line, from 1"),
      limit: z.number().int().optional().describe(`Number of lines. Default ${describeLimit(setup)}. Take 100 or more around a place you will edit.`),
    }),
  },
  compactFrom: 32_000,

  async execute(args, ctx) {
    const path = await authorizePath(args.filePath, ctx, "read")
    const display = relative(ctx.root, path) || basename(path)

    // Allowed by default; only secret files inside the workspace (*.env / *.pem /
    // *id_rsa* …) pop a prompt
    await ctx.ask({ permission: "read", patterns: [workspacePattern(path, ctx.root)] })

    const stat = statOrUndefined(path)
    if (!stat) throw new Error(missingFile(args.filePath, path))
    if (stat.isDirectory()) return readDirectory(path, display, args, ctx)
    // ⚠ Before anything opens it: opening a named pipe waits for a writer, and that wait
    //   holds the whole program, not only this call
    if (!stat.isFile()) throw new Error(`${args.filePath} is not a regular file (a pipe, a socket or a device), so there is nothing to read.`)
    if (IMAGE.test(path)) return readImage(path, display, args.filePath, stat.size, ctx)
    if (isBinaryFile(path)) throw new Error(`${args.filePath} is a binary file, and read returns text only. If you need something from it, use a program made for it in bash.`)

    // ★ The stamp is taken from **before the read**; for why, see noteRead in
    //   fs/freshness.ts
    const stamp = { mtimeMs: stat.mtimeMs, size: stat.size }
    const { result, seen } = await readFile(path, display, args, ctx)
    // Record it only if the read succeeded: past the end of the file the model saw nothing
    noteRead(ctx.sessionID, path, stamp, seen)
    return result
  },
}

// ────────────────────────────────────────────────── Folders

function readDirectory(path: string, display: string, args: Args, ctx: ToolContext): ToolResult {
  const entries = readdirSync(path, { withFileTypes: true })
    .map((entry) => {
      const folder = entry.isDirectory() || (entry.isSymbolicLink() && statOrUndefined(join(path, entry.name))?.isDirectory())
      return folder ? entry.name + "/" : entry.name
    })
    .sort((a, b) => a.localeCompare(b))

  const limits = limitsOf(ctx), offset = args.offset ?? 1
  const budget = budgetOf(limits.read.bytes, limits.toolResultTokens)
  const shown: string[] = []
  for (const entry of entries.slice(offset - 1, offset - 1 + Math.min(args.limit ?? Infinity, limits.read.lines))) {
    if (!budget.take(entry)) break
    shown.push(entry)
  }
  const last = offset - 1 + shown.length, truncated = last < entries.length
  const footer = truncated || offset > 1
    ? `(entries ${offset}-${last} of ${entries.length}${truncated ? `; continue with offset ${last + 1}` : ""})`
    : `(${entries.length} ${entries.length === 1 ? "entry" : "entries"})`

  return {
    output: [...shown, footer].join("\n"),
    title: display + "/",
    metadata: { truncated, preview: shown.slice(0, 20).join("\n"), entries: entries.length },
  }
}

// ────────────────────────────────────────────────── Images

function readImage(path: string, display: string, label: string, size: number, ctx: ToolContext): ToolResult {
  // ★ Its own sentence. "Cannot read binary file" sent the model off to decode the PNG in
  //   Python and compile a Swift OCR tool, for a picture the user had already attached to
  //   the message it was answering
  if (!ctx.images) {
    throw new Error(`${label} is an image, and read returns text only. If the user attached it, it is already in their message as an image: look at it there. If not, ask them to attach it with @${label}. Do not decode it with other tools.`)
  }
  if (size > MAX_IMAGE_BYTES) throw new Error(`${label} is an image of ${(size / 1_000_000).toFixed(1)} MB, and at most ${MAX_IMAGE_BYTES / 1_000_000} MB can be shown to you. Make a smaller copy with an image program and read that.`)
  const bytes = readFileSync(path)
  // By its first bytes: a `.png` that is really a JPEG, sent under the wrong type, is refused
  // by the provider with an error that doesn't say which image it means
  const mediaType = imageType(bytes)
  if (!mediaType) throw new Error(`${label} is an image in a format that can't be shown to you. PNG, JPEG, GIF and WebP can: convert a copy with an image program and read that.`)
  return {
    output: `The image ${label} (${mediaType.slice(6)}, ${Math.max(1, Math.round(size / 1024))} KB).`,
    images: [{ mediaType, data: `data:${mediaType};base64,${bytes.toString("base64")}`, filename: basename(path) }],
    title: display,
    metadata: { truncated: false, image: mediaType },
  }
}

// ────────────────────────────────────────────────── Files

async function readFile(path: string, display: string, args: Args, ctx: ToolContext): Promise<{ result: ToolResult; seen: SeenLines }> {
  const limits = limitsOf(ctx)
  const offset = args.offset ?? 1, limit = Math.min(args.limit ?? Infinity, limits.read.lines)
  const budget = budgetOf(limits.read.bytes, limits.toolResultTokens)

  const raw: string[] = []
  let full = false
  /** The first line of which only a part was shown: from there on the file wasn't seen whole */
  let clipped: number | undefined
  const count = await scanLines(path, (number) => number >= offset && !full, (line, number) => {
    const text = line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}... (line truncated to ${MAX_LINE_LENGTH} chars)` : line
    // The first line always fits, or there would be no way to get past it
    if (raw.length >= limit || (!budget.take(`${number}: ${text}`) && raw.length > 0)) {
      full = true
      return
    }
    if (text !== line) clipped ??= number
    raw.push(text)
  })

  // An empty file is fine from its start
  if (count < offset && !(count === 0 && offset === 1)) {
    throw new Error(`${args.filePath} has only ${count} line${count === 1 ? "" : "s"}, so there is nothing at line ${offset}.`)
  }

  const last = offset + raw.length - 1, more = last < count
  const footer = more ? `(lines ${offset}-${last} of ${count}; continue with offset ${last + 1})` : `(end of file, ${count} line${count === 1 ? "" : "s"})`

  // ★ "Local" does not mean "written by the user". This file may be the README of a
  //   dependency npm install brought in, the root of a freshly cloned repo, a downloaded
  //   example. Only flag it, **never alter the content**: alter it and edit's oldString
  //   no longer matches the bytes on disk. See the asymmetry in the tool/untrusted.ts
  //   file header
  const warning = inspectLocalText(raw.join("\n"))

  return {
    result: {
      output: [...raw.map((line, i) => `${i + offset}: ${line}`), footer, ...warning].join("\n"),
      title: display,
      metadata: {
        truncated: more,
        preview: raw.slice(0, 20).join("\n"),
        lines: raw.length,
        /** First line shown and lines in the file, for front ends that number the text themselves */
        start: offset,
        total: count,
        ...(warning.length > 0 ? { flagged: true } : {}),
      },
    },
    seen: { from: offset, to: clipped === undefined ? last : clipped - 1, end: !more && clipped === undefined },
  }
}

function budgetOf(bytes: number, tokens: number): { take(line: string): boolean } {
  let bytesLeft = bytes, tokensLeft = tokens - FOOTER_TOKENS
  return {
    take(line) {
      bytesLeft -= Buffer.byteLength(line, "utf8") + 1
      tokensLeft -= resultTokens(line) + 0.5
      return bytesLeft >= 0 && tokensLeft >= 0
    },
  }
}

/** More than MAX_LINE_LENGTH characters can take, so what is cut here is cut again later */
const MAX_LINE_BYTES = MAX_LINE_LENGTH * 4 + 4

/**
 * Hands over the wanted lines and returns how many there are in all. The others are counted
 * without being decoded, and of a very long line only the start is kept.
 */
async function scanLines(path: string, wanted: (number: number) => boolean, take: (line: string, number: number) => void): Promise<number> {
  let number = 1, started = false, want = wanted(1)
  let parts: Uint8Array[] = [], held = 0
  const finish = () => {
    if (want) {
      const text = new TextDecoder("utf-8", { ignoreBOM: number > 1 }).decode(Buffer.concat(parts))
      take(text.endsWith("\r") ? text.slice(0, -1) : text, number)
    }
    parts = []
    held = 0
    started = false
    want = wanted(++number)
  }
  for await (const chunk of Bun.file(path).stream()) {
    for (let from = 0; from < chunk.length;) {
      const at = chunk.indexOf(10, from), to = at === -1 ? chunk.length : at
      if (want && held < MAX_LINE_BYTES) {
        const piece = chunk.subarray(from, Math.min(to, from + MAX_LINE_BYTES - held))
        parts.push(piece)
        held += piece.length
      }
      started = true
      if (at === -1) break
      finish()
      from = at + 1
    }
  }
  if (started) finish()
  return number - 1
}

// ────────────────────────────────────────────────── Helpers

function statOrUndefined(path: string) {
  try {
    return statSync(path)
  } catch {
    return undefined
  }
}

/**
 * The error for a file that isn't there, with up to three similar names.
 *
 * Deliberately cheap: same directory, substring both ways, case-insensitive. No edit
 * distance: the usual mistake is a wrong extension or a plural.
 */
export function missingFile(label: string, path: string): string {
  const dir = dirname(path), base = basename(path)
  const stem = base.toLowerCase().replace(/\.[^.]+$/, "")
  let similar: string[] = []
  try {
    similar = readdirSync(dir)
      .filter((item) => {
        const lower = item.toLowerCase(), other = lower.replace(/\.[^.]+$/, "")
        return other.length > 1 && stem.length > 1 && (lower.includes(stem) || stem.includes(other))
      })
      .slice(0, 3)
      .map((item) => join(dir, item))
  } catch {
    // The directory itself doesn't exist; no suggestions to give
  }
  return similar.length > 0
    ? `File not found: ${label}\nSimilar names here:\n${similar.join("\n")}`
    : `File not found: ${label}\nLook for it with glob, for example **/${base}`
}
