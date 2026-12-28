/**
 * Content search: the system's ripgrep if there is one, otherwise the same in TypeScript.
 *
 * Deliberately **not** "if it's missing, download it": a local tool silently going online
 * to fetch a program on its first run is a poor trust posture.
 *
 * ★ Both must give the same matches, or the agent behaves differently on another machine.
 *   Hence the flags (no global ignore files, .gitignore also without a repository, `\r\n`
 *   as a line end) and the translation of the pattern: ripgrep reads Rust expressions,
 *   where `(?i)` and `[[:alpha:]]` are ordinary, and JavaScript rejects the one and
 *   silently misreads the other.
 *
 * ★ Neither asks. A question per file that may hold a secret made every search in a
 *   repository with a `.env` stop for an answer, and fail without one. Such files are left
 *   out and named, whether or not they contain the pattern: naming only those that do
 *   would tell, one search at a time, what is in them.
 */
import { installed } from "../env/installed.ts"
import { readEnv } from "../env/vars.ts"
import { plainEnv } from "../env/whitelist.ts"
import { statSync } from "node:fs"
import { join, resolve } from "node:path"
import { delay } from "../util/delay.ts"
import { pauses } from "../util/pause.ts"
import { isBinaryPath } from "./binary.ts"
import { pathGlob } from "./glob.ts"
import { DEPENDENCY_DIRS, walk } from "./walk.ts"

export interface Match {
  /** Path relative to cwd */
  path: string
  /** 1-based */
  line: number
  text: string
}

export interface GrepResult {
  matches: Match[]
  /** There are more matches than `limit` */
  truncated: boolean
  /** Left out because `skip` said so. At most MAX_NAMED of them; skippedCount counts all */
  skipped: string[]
  skippedCount: number
  /** How many files `include`, .gitignore and `skip` left to search. Not counted to the end when truncated */
  files: number
  /** .gitignore excludes all of them; they were searched because there was nothing else */
  excluded?: boolean
  /** What else kept the search from being complete, in words for the model */
  incomplete?: string
  engine: "ripgrep" | "fallback"
}

export interface GrepOptions {
  cwd: string
  /** The workspace */
  root: string
  /** Only this file, relative to cwd */
  file?: string
  pattern: string
  include?: string
  limit: number
  /** Characters shown of one line, taken around the match */
  lineChars?: number
  /** Whether a file (relative to cwd) is left out */
  skip?(path: string): boolean
  /** Also what .gitignore excludes */
  ignored?: boolean
  signal?: AbortSignal
}

const DEFAULT_LINE_CHARS = 2000
/** A match event longer than this belongs to generated data; there is nothing to read in it */
const MAX_EVENT_CHARS = 4 * 1024 * 1024
/** The fallback reads a file whole, so it leaves larger ones to ripgrep */
const FALLBACK_MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_NAMED = 10
/** Long enough for any project; what takes longer is a search of a whole disk */
const TIME_LIMIT_MS = 30_000
/** With more matches than fit, how long the names of the files left out may still take */
const NAMING_MS = 250
/** Files the fallback reads at a time */
const READ_AT_ONCE = 64

export class InvalidPatternError extends Error {
  constructor(pattern: string, detail: string) {
    super(`The pattern ${pattern} is not a valid regular expression: ${detail}. To search for this exact text, use ${escapePattern(pattern)}`)
    this.name = "InvalidPatternError"
  }
}

export function escapePattern(text: string): string {
  return text.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&")
}

/** Set ALFA_NO_RG=1 to force the fallback (for tests) */
export function ripgrepPath(root: string): string | undefined {
  return readEnv("NO_RG") === "1" ? undefined : installed("rg", root)
}

export async function grep(options: GrepOptions): Promise<GrepResult> {
  const rg = ripgrepPath(options.root)
  const search = async (options: GrepOptions) => (rg ? await grepWithRipgrep(rg, options) : undefined) ?? grepFallback(options)
  const result = await search(options)
  if (result.files > 0 || result.skippedCount > 0 || options.file || options.ignored) return result
  const other = await search({ ...options, ignored: true })
  return other.files > 0 || other.skippedCount > 0 ? { ...other, excluded: true } : result
}

// ────────────────────────────────────────────── ripgrep

/** undefined = this ripgrep is too old for the flags, so the other way has to do */
async function grepWithRipgrep(rg: string, options: GrepOptions): Promise<GrepResult | undefined> {
  const common = [
    "--no-config", // or RIPGREP_CONFIG_PATH of the user changes what is found
    "--hidden", // .github and the like are part of a project
    ...(options.ignored ? ["--no-ignore"] : ["--no-require-git", "--no-ignore-global", "--no-ignore-dot"]),
    ...[".git", ...DEPENDENCY_DIRS].map((name) => `--glob=!${name}`),
  ]
  // ⚠ Not as --glob: a positive glob overrides .gitignore, and `*.log` would then search
  //   every ignored log. A type narrows without overriding, but knows only file names, so
  //   a pattern with a folder in it is checked on the results alone
  const include = options.include === undefined || options.file ? undefined : pathGlob(options.include, { anyDepth: true })
  if (include?.names) common.push(...include.names.map((name) => `--type-add=alfainclude:${name}`), "--type=alfainclude")
  const wanted = (path: string) => include === undefined || include.names !== undefined || include.match(path)
  // Matches come file by file
  let last: string | undefined, out = false
  const leftOut = (path: string): boolean => {
    if (path !== last) [last, out] = [path, !wanted(path) || options.skip?.(path) === true]
    return out
  }

  const signal = AbortSignal.any([AbortSignal.timeout(TIME_LIMIT_MS), ...(options.signal ? [options.signal] : [])])
  const search = async (order: string[]) => {
    const target = options.file ? `./${options.file}` : "."
    const child = Bun.spawn([rg, ...common, "--json", "--crlf", "--no-messages", ...order, "--engine=auto", "--", options.pattern, target], {
      cwd: options.cwd, env: plainEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe", signal,
    })
    const stderr = new Response(child.stderr).text()
    const matches: Match[] = []
    let truncated = false, tooLong = false
    for await (const event of textLines(child.stdout)) {
      if (event === undefined) { tooLong = true; continue }
      // Before it is parsed: with a folder in `include`, nearly all of them are about other files
      const early = /^\{"type":"match","data":\{"path":\{"text":"([^"\\]+)"/.exec(event)?.[1]
      if (early !== undefined && leftOut(normalizeRelative(early))) continue
      const match = parseRipgrepLine(event, options.lineChars ?? DEFAULT_LINE_CHARS)
      if (!match || leftOut(match.path)) continue
      if (matches.length >= options.limit) {
        truncated = true
        child.kill()
        break
      }
      matches.push(match)
    }
    return { matches, truncated, tooLong, code: await child.exited, message: (await stderr).trim() }
  }

  const listing = options.file ? undefined : ripgrepFiles(rg, common, wanted, options, signal)
  // Sorted, so that the same search gives the same lines when there are too many of them.
  // ripgrep sorts with one thread, ten times slower, so it does only when that is so
  let found = await search([])
  if (found.truncated && !options.file && !signal.aborted) found = await search(["--sort=path"])
  const { truncated, code, message } = found
  const files = await listing?.done(truncated) ?? { skipped: [], skippedCount: 0, files: 1 }
  if (options.signal?.aborted) throw new Error("Search interrupted")
  const timedOut = signal.aborted
  // 0 = matches, 1 = none, 2 = an error, with or without matches from the other files
  if (code === 2 && !truncated && !timedOut) {
    if (/regex parse error|error parsing regex|PCRE2: error compiling/i.test(message)) {
      throw new InvalidPatternError(options.pattern, message.split("\n").at(-1)!.replace(/^error: /, ""))
    }
    if (/unrecognized flag|unexpected argument|invalid value/i.test(message)) return undefined
  }
  const incomplete = timedOut ? timeNote() : code === 2 ? "some files could not be read" : found.tooLong ? "some matches are in lines too long to show" : undefined
  return { matches: found.matches.toSorted((a, b) => byPath(a.path, b.path)), truncated, ...files, ...(incomplete ? { incomplete } : {}), engine: "ripgrep" }
}

/** Folder by folder, as a sorted walk comes by them */
function byPath(a: string, b: string): number {
  const one = a.replaceAll("/", "\0"), other = b.replaceAll("/", "\0")
  return one < other ? -1 : one > other ? 1 : 0
}

type Files = Pick<GrepResult, "skipped" | "skippedCount" | "files">

/** Which files the search is about, and which of them it must leave out */
function ripgrepFiles(rg: string, common: string[], wanted: (path: string) => boolean, options: GrepOptions, signal: AbortSignal): { done(hurry: boolean): Promise<Files> } {
  const list = Bun.spawn([rg, ...common, "--files", "--no-messages", "--", "."], { cwd: options.cwd, env: plainEnv(), stdin: "ignore", stdout: "pipe", stderr: "ignore", signal })
  const skipped: string[] = []
  let files = 0
  const read = (async () => {
    for await (const line of textLines(list.stdout)) {
      const path = normalizeRelative(line ?? "")
      if (!path || !wanted(path)) continue
      if (options.skip?.(path)) skipped.push(path)
      else files++
    }
  })()
  return {
    async done(hurry) {
      await (hurry ? Promise.race([read, delay(NAMING_MS)]) : read)
      list.kill()
      return { skipped: skipped.toSorted(byPath).slice(0, MAX_NAMED), skippedCount: skipped.length, files }
    },
  }
}

/** Lines of a stream. undefined = one that was too long to keep */
async function* textLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string | undefined> {
  const decoder = new TextDecoder(), pause = pauses()
  let held: string[] = [], size = 0
  const finish = (): string | undefined => {
    const line = size > MAX_EVENT_CHARS ? undefined : held.join("")
    held = []
    size = 0
    return line
  }
  const hold = (text: string) => {
    size += text.length
    if (size <= MAX_EVENT_CHARS) held.push(text)
  }
  try {
    for await (const chunk of stream) {
      const parts = decoder.decode(chunk, { stream: true }).split("\n")
      for (const part of parts.slice(0, -1)) {
        hold(part)
        yield finish()
        if (pause.due()) await pause.take()
      }
      hold(parts.at(-1)!)
    }
  } catch (error) {
    // Killed because of the time limit or esc; what was read counts
    if (!(error instanceof Error) || error.name !== "AbortError") throw error
  }
  if (size > 0) yield finish()
}

function parseRipgrepLine(raw: string, lineChars: number): Match | undefined {
  if (!raw.startsWith('{"type":"match"')) return undefined
  try {
    const { data } = JSON.parse(raw)
    const path = normalizeRelative(data.path?.text ?? "")
    if (!path) return undefined
    const text = String(data.lines?.text ?? Buffer.from(data.lines?.bytes ?? "", "base64").toString("utf8")).replace(/\r?\n$/, "")
    return { path, line: Number(data.line_number ?? 0), text: clipLine(text, () => Buffer.from(text).subarray(0, data.submatches?.[0]?.start ?? 0).toString("utf8").length, lineChars) }
  } catch {
    return undefined
  }
}

function normalizeRelative(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.?\//, "")
}

/** The part of a long line around the match; its start alone may not even show why it matched */
function clipLine(text: string, matchAt: () => number, max: number): string {
  if (text.length <= max) return text
  const at = matchAt(), from = at < max * 0.7 ? 0 : Math.min(at - Math.floor(max / 3), text.length - max)
  return `${from > 0 ? "…" : ""}${text.slice(from, from + max)}${from + max < text.length ? "…" : ""}`
}

function timeNote(): string {
  return `it was stopped after ${TIME_LIMIT_MS / 1000} seconds`
}

// ────────────────────────────────────────────── the same in TypeScript

export async function grepFallback(options: GrepOptions): Promise<GrepResult> {
  const { cwd, limit, signal } = options
  const regex = toRegExp(options.pattern), anywhere = overLines(regex)
  const include = options.include === undefined || options.file ? undefined : pathGlob(options.include, { anyDepth: true })
  const matches: Match[] = [], skipped: string[] = [], started = performance.now(), pause = pauses()
  let truncated = false, large = 0, slow = false, files = 0, batch: string[] = []

  /** ★ Many at a time: one after the other, and split into lines, a large repository took twenty seconds */
  const search = async (): Promise<void> => {
    const texts = await Promise.all(batch.map((file) => Bun.file(resolve(cwd, file)).slice(0, FALLBACK_MAX_FILE_BYTES + 1).text().catch(() => "")))
    for (const [i, file] of batch.entries()) {
      if (truncated) break
      if (pause.due()) await pause.take()
      const text = texts[i]!
      // Three bytes at most for one unit of a string
      if (text.length * 3 > FALLBACK_MAX_FILE_BYTES && statSync(resolve(cwd, file), { throwIfNoEntry: false })?.size! > FALLBACK_MAX_FILE_BYTES) { large++; continue }
      if (anywhere && !anywhere.test(text)) continue
      if (text.includes("\u0000")) continue // a binary file the extension check didn't catch
      for (const [at, raw] of (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n").entries()) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw, hit = regex.exec(line)
        if (!hit) continue
        if (matches.length >= limit) { truncated = true; break }
        matches.push({ path: normalizeRelative(file), line: at + 1, text: clipLine(line, () => hit.index, options.lineChars ?? DEFAULT_LINE_CHARS) })
      }
    }
    batch = []
  }

  let fullSince: number | undefined
  for await (const file of options.file ? [options.file] : walk(cwd, { signal, ignored: options.ignored, into: include?.into })) {
    if (signal?.aborted) break
    if (include && !include.match(file)) continue
    if (options.skip?.(file)) { skipped.push(file); continue }
    files++
    // The rest of the walk only collects the names above
    if (truncated || slow) {
      if (performance.now() - (fullSince ??= performance.now()) > NAMING_MS) break
      continue
    }
    if (performance.now() - started > TIME_LIMIT_MS) { slow = true; continue }
    if (!isBinaryPath(file)) batch.push(file)
    if (batch.length >= READ_AT_ONCE) await search()
  }
  if (signal?.aborted) throw new Error("Search interrupted")
  await search()
  const incomplete = slow ? timeNote() : large > 0 ? `${large} file${large === 1 ? " is" : "s are"} larger than ${FALLBACK_MAX_FILE_BYTES / 1024 / 1024} MB` : undefined
  return { matches, truncated, skipped: skipped.slice(0, MAX_NAMED), skippedCount: skipped.length, files, ...(incomplete ? { incomplete } : {}), engine: "fallback" }
}

/**
 * The same expression for a whole text at once: where it doesn't match, no line does. undefined
 * = that can't be said, because what must not stand next to a match may stand in the next line
 */
function overLines(regex: RegExp): RegExp | undefined {
  return /\(\?<?!/.test(regex.source) ? undefined : new RegExp(regex.source, [...new Set(`${regex.flags}m`)].join(""))
}

const POSIX_CLASSES: Record<string, string> = {
  alnum: "a-zA-Z0-9", alpha: "a-zA-Z", ascii: "\\x00-\\x7f", blank: " \\t", cntrl: "\\x00-\\x1f\\x7f", digit: "0-9", graph: "!-~",
  lower: "a-z", print: " -~", punct: "!-\\/:-@\\[-`{-~", space: "\\s", upper: "A-Z", word: "\\w", xdigit: "0-9a-fA-F",
}

/** What Rust expressions write differently: flags in front, POSIX classes, group names, anchors */
export function toRegExp(pattern: string): RegExp {
  let source = pattern, flags = ""
  for (let hit = /^\(\?([a-zA-Z]+)\)/.exec(source); hit; hit = /^\(\?([a-zA-Z]+)\)/.exec(source)) {
    if (!/^[imsu]+$/.test(hit[1]!)) throw new InvalidPatternError(pattern, `the flags (?${hit[1]}) are not supported`)
    flags += hit[1]!.replaceAll("u", "")
    source = source.slice(hit[0].length)
  }
  source = source
    .replace(/\[:(\^?)([a-z]+):\]/g, (whole, not: string, name: string) => (not || !POSIX_CLASSES[name] ? whole : POSIX_CLASSES[name]!))
    .replaceAll("(?P<", "(?<")
    .replace(/\\(.)/gs, (whole, char: string) => (char === "A" ? "^" : char === "z" || char === "Z" ? "$" : char === "<" || char === ">" ? "\\b" : whole))
  try {
    return new RegExp(source, [...new Set(flags)].join(""))
  } catch (error) {
    throw new InvalidPatternError(pattern, (error instanceof Error ? error.message : String(error)).replace(/^Invalid regular expression: /, ""))
  }
}

/** Folders that are never searched and that a .gitignore may not mention, if they are here */
export function skippedFolders(cwd: string): string[] {
  return DEPENDENCY_DIRS.filter((name) => {
    try { return statSync(join(cwd, name)).isDirectory() } catch { return false }
  })
}
