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
import { within } from "../fs/guard.ts"

export interface SyntaxProblem {
  /** 1-based */
  line: number
  message: string
}

const SCRIPT: Record<string, "ts" | "tsx" | "jsx"> = {
  ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".js": "jsx", ".jsx": "jsx", ".mjs": "jsx", ".cjs": "jsx",
}
/** These have .json in their name and allow comments */
const WITH_COMMENTS = /^(?:tsconfig|jsconfig|devcontainer|\.eslintrc|\.babelrc|\.swcrc|language-configuration|settings|launch|tasks|extensions)\b.*\.json$/i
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
  if (loader) return scriptProblem(text, loader)
  if (extension === ".json" && !WITH_COMMENTS.test(name)) return jsonProblem(text)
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
  // -I -S: no code of the folder, the user or an installed package runs before ours. The
  // version goes with the message, because an older one doesn't know newer syntax
  const script = "import ast,sys\ntry:\n ast.parse(sys.stdin.buffer.read())\nexcept SyntaxError as e:\n print(e.lineno or 1, '%s (checked with Python %d.%d)' % (e.msg, *sys.version_info[:2]))"
  const out = await parse(["python3", "python"], ["-I", "-S", "-c", script], text, root)
  const hit = /^(\d+) (.+)/.exec(out?.stdout ?? "")
  return hit ? { line: Number(hit[1]), message: hit[2]! } : undefined
}

async function shellProblem(text: string, root: string): Promise<SyntaxProblem | undefined> {
  if (/^#!/.test(text) && !/^#!.*\b(?:ba|da)?sh\b/.test(text)) return undefined
  const out = await parse(["bash"], ["--noprofile", "--norc", "-n"], text, root)
  if (!out || out.code === 0) return undefined
  const hit = /line (\d+): (.+)/.exec(out.stderr)
  return hit ? { line: Number(hit[1]), message: hit[2]! } : undefined
}

async function parse(programs: string[], args: string[], text: string, root: string): Promise<{ code: number | null; stdout: string; stderr: string } | undefined> {
  const file = programs.map((name) => Bun.which(name)).find((found) => found && !within(found, root) && !isPlaceholder(found))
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

/** On a Mac without the developer tools /usr/bin/python3 only opens a window that offers to install them */
function isPlaceholder(file: string): boolean {
  return process.platform === "darwin" && file.startsWith("/usr/bin/python") && !existsSync("/Library/Developer/CommandLineTools/usr/bin/python3") && !existsSync("/Applications/Xcode.app")
}

// ─────────────────────────────────────────────── JSON

/** JSON.parse says what is wrong but not where, so this finds the place */
export function jsonProblem(text: string): SyntaxProblem | undefined {
  try {
    JSON.parse(text)
    return undefined
  } catch (error) {
    const at = jsonErrorOffset(text)
    const message = (error as Error).message.replace(/^JSON Parse error: /, "")
    return { line: text.slice(0, at).split("\n").length, message }
  }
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
