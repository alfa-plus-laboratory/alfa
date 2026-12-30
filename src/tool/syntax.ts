/**
 * A syntax check right after a file was changed.
 *
 * A small model breaks a bracket or an indentation far more often than a large one, and
 * learns of it many steps later from a test log that blames another line. Told in the same
 * result, it repairs it at once. Only syntax: types and imports need the whole project.
 *
 * ★ Only what this change broke is reported. An error that was there before, or a dialect
 *   the parser here doesn't know, would send the model off to repair what isn't its task.
 *   The one exception is a break alfa has reported already and that is still there: silence
 *   would read as "fixed".
 *
 * Nothing here runs the file. Python and shell are parsed by their own programs, from
 * standard input, with an empty environment, and never by one that lies in the workspace.
 */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { basename, extname } from "node:path"
import { installed } from "../env/installed.ts"

export interface SyntaxProblem {
  /** 1-based */
  line: number
  message: string
  /** Set when the text may be right and the parser here too old for it: what to tell instead */
  doubt?: string
}

const SCRIPT: Record<string, "ts" | "tsx" | "jsx"> = {
  ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".js": "jsx", ".jsx": "jsx", ".mjs": "jsx", ".cjs": "jsx",
}
/** Declarations: here `export const version: string` is complete, and the parser wants a value */
const DECLARATIONS = /\.d\.(?:[^.]+\.)?[cm]?ts$/i
/** These have .json in their name and allow comments and a comma behind the last item */
const RELAXED_JSON = /^(?:tsconfig|jsconfig|devcontainer|\.eslintrc|\.oxlintrc|\.babelrc|\.swcrc|language-configuration|settings|launch|tasks|extensions|api-extractor|biome|deno|nx|turbo|wrangler)\b.*\.json$/i
/** Of all others a comment tells that they allow it, except of these */
const STRICT_JSON = /^(?:package|package-lock|npm-shrinkwrap|composer)\.json$/i
/**
 * Python's newer syntax, by the minor version that brought it. ast.parse of an older one says
 * the same about it as about a mistake
 */
const NEWER_PYTHON: ReadonlyArray<[number, RegExp]> = [
  [14, /^\s*except\b[^:(]*,|\b(?:t|tr|rt)["']/i],
  [13, /^\s*(?:(?:async\s+)?def|class|type)\s+\w+\s*\[.*=/],
  [12, /^\s*(?:(?:async\s+)?def|class)\s+\w+\s*\[|^\s*type\s+\w+.*=|\b(?:f|fr|rf)["']/i],
  [11, /^\s*except\s*\*/],
  [10, /^\s*(?:match|case)\b.*:|^\s*(?:async\s+)?with\s*\(/],
]
const MAX_CHARS = 1_000_000
const PARSER_TIMEOUT_MS = 2_000

/** session + path of files whose break was reported and not repaired yet */
const reported = new Set<string>()

export interface SyntaxCheck {
  sessionID: string
  path: string
  /** How the model named the file */
  label: string
  /** undefined if it didn't exist */
  before: string | undefined
  after: string
  root: string
}

/** Text to add to the result of the change, or undefined */
export async function syntaxReport(input: SyntaxCheck): Promise<{ text: string; problem: SyntaxProblem } | undefined> {
  const key = `${input.sessionID}\0${input.path}`
  const problem = await syntaxProblem(input.path, input.after, input.root).catch(() => undefined)
  if (!problem) return void reported.delete(key)
  const known = reported.has(key)
  if (!known && input.before !== undefined && await syntaxProblem(input.path, input.before, input.root).catch(() => undefined)) return undefined
  if (problem.doubt) return { problem, text: `${input.label}, line ${problem.line}: ${problem.message}. ${problem.doubt}` }
  reported.add(key)
  const lines = input.after.split("\n"), at = Math.min(problem.line, lines.length)
  const from = Math.max(1, at - 2), shown = lines.slice(from - 1, at + 2)
  return {
    problem,
    text: [
      known
        ? `${input.label} still has a syntax error, line ${problem.line}: ${problem.message}`
        : `This change left a syntax error in ${input.label} that was not there before, line ${problem.line}: ${problem.message}`,
      ...shown.map((line, i) => `${from + i}: ${line.length > 200 ? `${line.slice(0, 200)}…` : line}`),
      "Fix it before you go on.",
    ].join("\n"),
  }
}

/** The first syntax error; undefined = none, or a kind of file that isn't checked */
export async function syntaxProblem(path: string, text: string, root: string): Promise<SyntaxProblem | undefined> {
  if (text.length > MAX_CHARS || text.trim() === "") return undefined
  const name = basename(path), extension = extname(name).toLowerCase()
  const loader = SCRIPT[extension]
  if (loader) return DECLARATIONS.test(name) ? undefined : scriptProblem(text, loader)
  if (extension === ".json") return jsonProblem(text, STRICT_JSON.test(name) ? "strict" : RELAXED_JSON.test(name) ? "relaxed" : undefined)
  if (extension === ".py") return pythonProblem(text, root)
  if (extension === ".sh" || extension === ".bash" || (extension === "" && /^#!.*\b(?:ba)?sh\b/.test(text))) return shellProblem(text, root)
  return undefined
}

function scriptProblem(text: string, loader: "ts" | "tsx" | "jsx"): SyntaxProblem | undefined {
  try {
    new Bun.Transpiler({ loader }).transformSync(text)
    return undefined
  } catch (error) {
    // Several problems come as an AggregateError, a single one as itself
    const first = ((error as AggregateError).errors?.[0] ?? error) as { message?: string; position?: { line?: number } | null }
    return first.position?.line ? { line: first.position.line, message: first.message ?? "syntax error" } : undefined
  }
}

async function pythonProblem(text: string, root: string): Promise<SyntaxProblem | undefined> {
  // -I -S: no code of the folder, the user or an installed package runs before ours
  const script = "import ast,sys\ntry:\n ast.parse(sys.stdin.buffer.read())\nexcept SyntaxError as e:\n print(e.lineno or 1, *sys.version_info[:2], e.msg)"
  const out = await parse(installed("python3", root) ?? installed("python", root), ["-I", "-S", "-c", script], text)
  const hit = /^(\d+) (\d+) (\d+) (.+)/.exec(out?.stdout ?? "")
  if (!hit) return undefined
  const line = Number(hit[1]), version = `Python ${hit[2]}.${hit[3]}`, at = text.split("\n")[line - 1] ?? ""
  const newer = NEWER_PYTHON.find(([since, syntax]) => Number(hit[3]) < since && syntax.test(at))
  return {
    line, message: `${hit[4]} (checked with ${version})`,
    ...(newer ? { doubt: `This may be syntax of Python 3.${newer[0]} that ${version} cannot read. If the project uses 3.${newer[0]} or later, leave it as it is.` } : {}),
  }
}

async function shellProblem(text: string, root: string): Promise<SyntaxProblem | undefined> {
  if (/^#!/.test(text) && !/^#!.*\b(?:ba|da)?sh\b/.test(text)) return undefined
  // extglob, because -n reads `shopt -s extglob` without doing it, and then fails at `!(…)`
  const bash = [installed("bash", root), ...NEWER].find((file) => file !== undefined && file !== "/bin/bash" && existsSync(file)) ?? "/bin/bash"
  const out = await parse(bash, ["--noprofile", "--norc", "-O", "extglob", "-n"], text)
  if (!out || out.code === 0) return undefined
  const hit = /line (\d+): (.+)/.exec(out.stderr)
  if (!hit) return undefined
  // The script may be for a server. What the old one complains about can be lines away from what it doesn't know
  if (NEWER_BASH.test(text) && (await parse(bash, ["--noprofile", "--norc", "-c", "echo $BASH_VERSINFO"], ""))?.stdout.trim() === "3") return undefined
  return { line: Number(hit[1]), message: hit[2]! }
}

/** The bash of macOS is from 2007. Whoever has a newer one has it from Homebrew, and not always first in PATH */
const NEWER = ["/opt/homebrew/bin/bash", "/usr/local/bin/bash"]
/** What bash 3.2 takes for a mistake: `|&`, `&>>`, `;&`, `;;&`, `[[ -v x ]]`, `coproc`, `{fd}>` and a `case` inside `$(…)` */
const NEWER_BASH = /\|&|&>>|;&|\[\[[^\n]*\s-v\s|\bcoproc\b|\{\w+\}[<>]|\$\([^)]*\bcase\b/

async function parse(file: string | undefined, args: string[], text: string): Promise<{ code: number | null; stdout: string; stderr: string } | undefined> {
  if (!file || process.platform === "win32") return undefined
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"] })
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(undefined) }, PARSER_TIMEOUT_MS)
    let stdout = "", stderr = ""
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    // A parser that stops early closes its input while we still write
    child.stdin.on("error", () => {})
    child.once("error", () => { clearTimeout(timer); resolve(undefined) })
    child.once("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
    child.stdin.end(text)
  })
}

// ─────────────────────────────────────────────── JSON

/**
 * JSON.parse says what is wrong but not where, so this finds the place.
 *
 * @param kind undefined = strict, unless there is a comment in it: nobody writes one by
 *   mistake, while a comma behind the last item is a common slip
 */
export function jsonProblem(source: string, kind?: "strict" | "relaxed"): SyntaxProblem | undefined {
  let text = source
  try {
    JSON.parse(text)
    return undefined
  } catch {
    if (kind !== "strict") {
      const plain = blank(source, /\/\/[^\n]*|\/\*[^]*?\*\//)
      if (kind === "relaxed" || plain !== source) text = blank(plain, /,(?=\s*[}\]])/)
    }
  }
  try {
    JSON.parse(text)
    return undefined
  } catch (error) {
    const at = jsonErrorOffset(text)
    const message = (error as Error).message.replace(/^JSON Parse error: /, "")
    return { line: text.slice(0, at).split("\n").length, message }
  }
}

/** With what matches outside of strings replaced by spaces, so that the lines stay */
function blank(text: string, what: RegExp): string {
  return text.replace(new RegExp(`"(?:[^"\\\\\\n]|\\\\.)*"|${what.source}`, "g"), (hit) => (hit.startsWith('"') ? hit : hit.replace(/[^\n]/g, " ")))
}

function jsonErrorOffset(text: string): number {
  let at = 0
  const token = /\s*(?:([{}[\],:])|"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/y
  /** What closes each open bracket, and what may come next */
  const open: string[] = []
  let expect: "value" | "value or end" | "key" | "key or end" | "colon" | "comma or end" | "nothing" = "value"
  const skip = (from: number) => from + /^\s*/.exec(text.slice(from, from + 10_000))![0].length
  for (;;) {
    const start = skip(at)
    token.lastIndex = at
    const hit = token.exec(text)
    if (!hit) return start
    const mark = hit[1], first = text[start]
    if (mark === "}" || mark === "]") {
      const closable = expect === "comma or end" || (mark === "}" ? expect === "key or end" : expect === "value or end")
      if (!closable || open.pop() !== mark) return start
      expect = open.length ? "comma or end" : "nothing"
    } else if (mark === ",") {
      if (expect !== "comma or end") return start
      expect = open.at(-1) === "}" ? "key" : "value"
    } else if (mark === ":") {
      if (expect !== "colon") return start
      expect = "value"
    } else if (expect === "key" || expect === "key or end") {
      if (first !== '"') return start
      expect = "colon"
    } else if (expect === "value" || expect === "value or end") {
      if (mark) open.push(mark === "{" ? "}" : "]")
      expect = mark === "{" ? "key or end" : mark === "[" ? "value or end" : open.length ? "comma or end" : "nothing"
    } else return start
    at = token.lastIndex
  }
}
