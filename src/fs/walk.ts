/**
 * The files under a folder, without what .gitignore excludes.
 *
 * Used by glob, and by grep on a machine without ripgrep. `git ls-files` would know the
 * ignore rules better, but git runs programs that a repository's own configuration names,
 * and a search must not start anything.
 *
 * ★ Nothing outside the folder ever comes out: links aren't followed, and patterns are
 *   matched against the result. Bun.Glob, which did the walking before, expands `../` in a
 *   pattern, and `../../../../etc/host*` listed /etc.
 */
import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs"
import { dirname, join } from "node:path"

/** What a tool installs or generates. Seldom written in .gitignore by a project without git */
export const DEPENDENCY_DIRS = ["node_modules", ".venv", "__pycache__"]

export interface WalkOptions {
  /** Also what .gitignore excludes */
  ignored?: boolean
  /** Names from DEPENDENCY_DIRS to go into all the same */
  enter?: readonly string[]
  signal?: AbortSignal
}

/** Paths relative to `cwd`, with `/`. Sorted by name, so two runs give the same order */
export async function* walk(cwd: string, options: WalkOptions = {}): AsyncGenerator<string> {
  const skip = new Set([".git", ...DEPENDENCY_DIRS.filter((name) => !options.enter?.includes(name))])
  let paused = performance.now()
  async function* folder(relative: string, rules: readonly IgnoreFile[]): AsyncGenerator<string> {
    let entries: Dirent[]
    try {
      entries = readdirSync(join(cwd, relative), { withFileTypes: true })
    } catch {
      return // no permission, or gone in the meantime
    }
    const own = options.ignored ? undefined : readIgnoreFile(join(cwd, relative), relative)
    const active = own ? [...rules, own] : rules
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (options.signal?.aborted) return
      // Reading folders is synchronous; without a break the screen and esc would wait
      if (performance.now() - paused > 50) {
        await new Promise((resolve) => setImmediate(resolve))
        paused = performance.now()
      }
      const path = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!skip.has(entry.name) && !isIgnored(path, true, active)) yield* folder(path, active)
      } else if (entry.isFile() && entry.name !== ".git" && !isIgnored(path, false, active)) yield path
    }
  }
  yield* folder("", options.ignored ? [] : ancestors(cwd))
}

// ─────────────────────────────────────────────── .gitignore

interface Rule {
  pattern: RegExp
  negated: boolean
  directoryOnly: boolean
}

export interface IgnoreFile {
  /**
   * How to get from a path relative to the walked folder to one relative to the folder of
   * the file: cut this much, or put this in front
   */
  cut: number
  prefix: string
  rules: Rule[]
}

function readIgnoreFile(dir: string, relative: string, prefix = "", name = ".gitignore"): IgnoreFile | undefined {
  let text: string
  try {
    text = readFileSync(join(dir, name), "utf8")
  } catch {
    return undefined
  }
  const rules = parseIgnore(text)
  return rules.length > 0 ? { cut: relative ? relative.length + 1 : 0, prefix, rules } : undefined
}

/** The files above `cwd` that apply to it: up to the repository's root, that one first */
function ancestors(cwd: string): IgnoreFile[] {
  const out: IgnoreFile[] = []
  let dir = cwd, prefix = ""
  for (;;) {
    if (dir !== cwd) out.push(...[readIgnoreFile(dir, "", prefix)].filter((one) => one !== undefined))
    if (existsSync(join(dir, ".git"))) {
      out.push(...[readIgnoreFile(join(dir, ".git", "info"), "", prefix, "exclude")].filter((one) => one !== undefined))
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    prefix = `${dir.slice(parent.endsWith("/") ? parent.length : parent.length + 1)}/${prefix}`
    dir = parent
  }
  return out.reverse()
}

/** The last matching rule decides, and a deeper file comes after the ones above it */
export function isIgnored(path: string, directory: boolean, files: readonly IgnoreFile[]): boolean {
  for (let i = files.length - 1; i >= 0; i--) {
    const file = files[i]!, relative = file.prefix + path.slice(file.cut)
    for (let at = file.rules.length - 1; at >= 0; at--) {
      const rule = file.rules[at]!
      if ((!rule.directoryOnly || directory) && rule.pattern.test(relative)) return !rule.negated
    }
  }
  return false
}

export function parseIgnore(text: string): Rule[] {
  return text.split(/\r?\n/).flatMap((raw): Rule[] => {
    let line = raw.replace(/(?<!\\) +$/, "")
    if (line === "" || line.startsWith("#")) return []
    const negated = line.startsWith("!")
    if (negated) line = line.slice(1)
    const directoryOnly = line.endsWith("/")
    if (directoryOnly) line = line.slice(0, -1)
    // With a slash inside it counts from the folder of the file, without one at any depth
    const anchored = line.includes("/")
    if (line.startsWith("/")) line = line.slice(1)
    if (line === "") return []
    try {
      return [{ pattern: new RegExp(`^${anchored ? "" : "(?:.*/)?"}${globSource(line)}$`), negated, directoryOnly }]
    } catch {
      return [] // git ignores a line it can't read, too
    }
  })
}

function globSource(glob: string): string {
  let out = ""
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!
    if (char === "*") {
      if (glob[i + 1] !== "*") { out += "[^/]*"; continue }
      const starts = i === 0 || glob[i - 1] === "/"
      while (glob[i + 1] === "*") i++
      if (starts && glob[i + 1] === "/") { out += "(?:.*/)?"; i++ }
      else out += starts && i === glob.length - 1 ? ".+" : ".*"
    } else if (char === "?") out += "[^/]"
    else if (char === "[") {
      const end = glob.indexOf("]", i + 2)
      if (end === -1) { out += "\\["; continue }
      out += `[${glob.slice(i + 1, end).replace(/^!/, "^").replaceAll("\\", "\\\\")}]`
      i = end
    } else if (char === "\\" && i + 1 < glob.length) out += escape(glob[++i]!)
    else out += escape(char)
  }
  return out
}

function escape(char: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(char) ? `\\${char}` : char
}
