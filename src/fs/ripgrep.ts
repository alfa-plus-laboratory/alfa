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
import { readEnv } from "../env/vars.ts"
import { readFileSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { isBinaryPath } from "./binary.ts"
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
  /** What else kept the search from being complete, in words for the model */
  incomplete?: string
  engine: "ripgrep" | "fallback"
}

export interface GrepOptions {
  cwd: string
  /** Only this file, relative to cwd */
  file?: string
  pattern: string
  include?: string
  limit: number
  /** Characters shown of one line, taken around the match */
  lineChars?: number
  /** Whether a file (relative to cwd) is left out */
  skip?(path: string): boolean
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

export class InvalidPatternError extends Error {
  constructor(pattern: string, detail: string) {
    super(`The pattern ${pattern} is not a valid regular expression: ${detail}. To search for this exact text, use ${escapePattern(pattern)}`)
    this.name = "InvalidPatternError"
  }
}

export function escapePattern(text: string): string {
  return text.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&")
}

/**
 * ripgrep takes a name without a slash at any depth, Bun.Glob only at the top. ripgrep's
 * way wins; it is also what the model expects.
 */
export function normalizeIncludeGlob(include: string): string {
  const pattern = include.replace(/^\.\//, "")
  return pattern.includes("/") ? pattern : `**/${pattern}`
}

let rgPath: string | null | undefined

/** Probe once and cache. Set ALFA_NO_RG=1 to force the fallback (for tests). */
export function ripgrepPath(): string | null {
  if (rgPath === undefined) {
    rgPath = readEnv("NO_RG") === "1" ? null : (Bun.which("rg") ?? null)
  }
  return rgPath
}

export function __resetRipgrepCacheForTest(): void {
  rgPath = undefined
}

export async function grep(options: GrepOptions): Promise<GrepResult> {
  const rg = ripgrepPath()
  return (rg ? await grepWithRipgrep(rg, options) : undefined) ?? grepFallback(options)
}

// ────────────────────────────────────────────── ripgrep

/** undefined = this ripgrep is too old for the flags, so the other way has to do */
async function grepWithRipgrep(rg: string, options: GrepOptions): Promise<GrepResult | undefined> {
  const common = [
    "--no-config", // or RIPGREP_CONFIG_PATH of the user changes what is found
    "--hidden", // .github and the like are part of a project
    "--no-require-git", "--no-ignore-global", "--no-ignore-dot",
    ...[".git", ...DEPENDENCY_DIRS].map((name) => `--glob=!${name}`),
  ]
  // ⚠ Not as --glob: a positive glob overrides .gitignore, and `*.log` would then search
  //   every ignored log. A type narrows without overriding, but knows only file names, so
  //   a pattern with a folder in it is checked on the results alone
  const include = options.include === undefined ? undefined : new Bun.Glob(normalizeIncludeGlob(options.include))
  const name = options.include?.replace(/^(?:\.\/)?\*\*\//, "")
  if (name && !name.includes("/")) common.push(`--type-add=alfainclude:${name}`, "--type=alfainclude")

  const signal = AbortSignal.any([AbortSignal.timeout(TIME_LIMIT_MS), ...(options.signal ? [options.signal] : [])])
  const target = options.file ? [`./${options.file}`] : ["."]
  // Sorted, so that the same search gives the same lines when there are too many of them
  const search = Bun.spawn([rg, ...common, "--json", "--crlf", "--no-messages", "--sort=path", "--engine=auto", "--", options.pattern, ...target], {
    cwd: options.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", signal,
  })
  const stderr = new Response(search.stderr).text()
  const leftOut = options.file ? Promise.resolve(emptySkips()) : ripgrepSkips(rg, common, include, options, signal)

  const matches: Match[] = []
  let truncated = false, tooLong = false
  for await (const event of textLines(search.stdout)) {
    if (event === undefined) { tooLong = true; continue }
    const match = parseRipgrepLine(event, options.lineChars ?? DEFAULT_LINE_CHARS)
    if (!match || options.skip?.(match.path) || (include && !options.file && !include.match(match.path))) continue
    if (matches.length >= options.limit) {
      truncated = true
      search.kill()
      break
    }
    matches.push(match)
  }
  const code = await search.exited
  const skips = await leftOut
  if (options.signal?.aborted) throw new Error("Search interrupted")
  const timedOut = signal.aborted
  // 0 = matches, 1 = none, 2 = an error, with or without matches from the other files
  if (code === 2 && !truncated && !timedOut) {
    const message = (await stderr).trim()
    if (/regex parse error|error parsing regex|PCRE2: error compiling/i.test(message)) {
      throw new InvalidPatternError(options.pattern, message.split("\n").at(-1)!.replace(/^error: /, ""))
    }
    if (/unrecognized flag|unexpected argument|invalid value/i.test(message)) return undefined
  }
  const incomplete = timedOut ? timeNote() : code === 2 ? "some files could not be read" : tooLong ? "some matches are in lines too long to show" : undefined
  return { matches, truncated, ...skips, ...(incomplete ? { incomplete } : {}), engine: "ripgrep" }
}

type Skips = Pick<GrepResult, "skipped" | "skippedCount">
const emptySkips = (): Skips => ({ skipped: [], skippedCount: 0 })

function noteSkip(skips: Skips, path: string): void {
  skips.skippedCount++
  if (skips.skipped.length < MAX_NAMED) skips.skipped.push(path)
}

async function ripgrepSkips(rg: string, common: string[], include: Bun.Glob | undefined, options: GrepOptions, signal: AbortSignal): Promise<Skips> {
  const skips = emptySkips()
  if (!options.skip) return skips
  const list = Bun.spawn([rg, ...common, "--files", "--no-messages", "--sort=path", "--", "."], { cwd: options.cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal })
  for await (const line of textLines(list.stdout)) {
    const path = normalizeRelative(line ?? "")
    if (path && (!include || include.match(path)) && options.skip(path)) noteSkip(skips, path)
  }
  return skips
}

/** Lines of a stream. undefined = one that was too long to keep */
async function* textLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string | undefined> {
  const decoder = new TextDecoder()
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
  return path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\//, "")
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
  const regex = toRegExp(options.pattern)
  const include = options.include === undefined || options.file ? undefined : new Bun.Glob(normalizeIncludeGlob(options.include))
  const matches: Match[] = [], skips = emptySkips(), started = performance.now()
  let truncated = false, large = 0, slow = false
  let paused = started
  for await (const file of options.file ? [options.file] : walk(options.cwd, { signal: options.signal })) {
    if (options.signal?.aborted) throw new Error("Search interrupted")
    if (include && !include.match(file)) continue
    if (options.skip?.(file)) { noteSkip(skips, file); continue }
    // The rest of the walk only collects the names above
    if (truncated || slow) continue
    const now = performance.now()
    if (now - started > TIME_LIMIT_MS) { slow = true; continue }
    if (now - paused > 50) {
      await new Promise((done) => setImmediate(done))
      paused = performance.now()
    }
    const absolute = resolve(options.cwd, file)
    if (isBinaryPath(absolute)) continue
    let content: string
    try {
      if (statSync(absolute).size > FALLBACK_MAX_FILE_BYTES) { large++; continue }
      content = readFileSync(absolute, "utf8")
    } catch {
      continue
    }
    if (content.includes("\u0000")) continue // a binary file the extension check didn't catch
    if (content.endsWith("\n")) content = content.slice(0, -1)

    let line = 0
    for (const raw of content.split("\n")) {
      line++
      const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw
      const hit = regex.exec(text)
      if (!hit) continue
      if (matches.length >= options.limit) { truncated = true; break }
      matches.push({ path: normalizeRelative(file), line, text: clipLine(text, () => hit.index, options.lineChars ?? DEFAULT_LINE_CHARS) })
    }
  }
  const incomplete = slow ? timeNote() : large > 0 ? `${large} file${large === 1 ? " is" : "s are"} larger than ${FALLBACK_MAX_FILE_BYTES / 1024 / 1024} MB` : undefined
  return { matches, truncated, ...skips, ...(incomplete ? { incomplete } : {}), engine: "fallback" }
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
