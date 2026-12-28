/**
 * File index for `@` references.
 *
 * ── What it solves is "context budget", not "typing fewer characters" ──
 * Without it, there are only two ways to get the agent to look at a file: type the path
 * out correctly, character by character, or have it grep around to find it. The latter
 * burns a whole turn — one glob, a few reads, plus the times the model guesses the
 * wrong directory. And the path is right there in the user's head.
 *
 * ── It completes the path, not the file contents ──
 * Deliberately, for the same reason prompt/instructions.ts "doesn't support recursive
 * @path references": one `@` quietly stuffs three thousand lines of code into this
 * turn's context, and the user has no way to see why this turn was so slow and so
 * expensive. Completion is only responsible for **getting the path right**; whether to
 * read, and how much, is still the agent's call — it has read's offset/limit, and this
 * has none.
 *
 * ── Why one full scan + an in-memory index ──
 * Completion is a question answered **every frame** (redrawing the input box needs to
 * know how many candidate rows there are). Asking the file system each time would make
 * typing stall on IO. So we scan once, keep everything, and queries are pure memory.
 * The cost is a stale index — rescanned on ctrl-r and "after a turn finishes", rather
 * than by installing a watcher: a watcher over tens of thousands of files doesn't earn
 * back its complexity in this program.
 */
import type { CompletionItem } from "./commands.ts"
import { plainEnv } from "../env/whitelist.ts"
import { ripgrepPath } from "../fs/ripgrep.ts"
import { walk } from "../fs/walk.ts"

/**
 * Cap on files indexed. In any repo bigger than that, completion is useless anyway — the
 * candidates are all same-name files
 */
const MAX_FILES = 20_000
/** Candidates per query. The popup draws only 6 rows; the extra ones feed "… N more" */
const MAX_ITEMS = 30

export class FileIndex {
  private readonly root: string
  /** Paths relative to root, forward slashes */
  private paths: string[] = []
  /**
   * Directory set derived from paths (with trailing slash). Directories themselves must
   * be completable too — for drilling down level by level
   */
  private dirs: string[] = []
  private scanning = false
  private scanned = false
  /** +1 on every rescan; the query cache is invalidated by it */
  private generation = 0
  private cache: { key: string; items: CompletionItem[] } | undefined

  constructor(root: string) {
    this.root = root
  }

  get size(): number {
    return this.paths.length
  }

  get ready(): boolean {
    return this.scanned
  }

  /**
   * Rescan. Concurrent calls fold into one — pressing ctrl-r three times in a row
   * shouldn't scan three times.
   *
   * Fails silently: completion missing a few candidates must not make anything else
   * go wrong.
   */
  async refresh(): Promise<void> {
    if (this.scanning) return
    this.scanning = true
    try {
      const found = await scan(this.root)
      this.paths = found
      this.dirs = directoriesOf(found)
      this.scanned = true
      this.generation += 1
      this.cache = undefined
    } catch {
      // Failing to scan still counts as "scanned", so queries don't retry every time
      this.scanned = true
    } finally {
      this.scanning = false
    }
  }

  /**
   * Look up candidates. **Synchronous**, because completion is a question answered every
   * frame.
   *
   * If nothing has been scanned yet, kick off a scan in passing and return empty. The
   * host also starts the initial scan and repaints when it finishes. Make this an await
   * and the first `@` typed would freeze the input box.
   */
  search(query: string, limit = MAX_ITEMS): CompletionItem[] {
    if (!this.scanned) {
      void this.refresh()
      return []
    }
    const key = `${this.generation}\u0000${query}`
    if (this.cache?.key === key) return this.cache.items
    const items = rank(this.paths, this.dirs, query, limit)
    this.cache = { key, items }
    return items
  }
}

// ───────────────────────────────────────────── ranking

/**
 * Candidate ranking. **The rules must be runnable in your head** — a fuzzy-match score
 * model looks clever, but the user can't predict "why is this one on top", and ends up
 * reading the whole list every time.
 *
 *   0  file name starts with it    app.ts        ← typing `app`, this is what you want
 *   1  file name contains it       my-app.ts
 *   2  path contains it            src/app/x.ts
 *
 * When the query contains `/`, match by path only: at that point what the user typed is
 * already a piece of path, and comparing it against file names only turns up a pile of
 * unrelated things.
 */
function rank(paths: readonly string[], dirs: readonly string[], query: string, limit: number): CompletionItem[] {
  const q = query.toLowerCase()
  // Empty query: **shallower first**. The few files at the repo root (README,
  // package.json) answer "what kind of project is this", and no random file deep in
  // src does
  if (q.length === 0) {
    const shallow = [...paths].sort(byDepth).slice(0, limit)
    return shallow.map((path) => item(path, false))
  }

  const byPath = q.includes("/")
  const scored: Array<{ path: string; dir: boolean; rank: number }> = []

  const consider = (path: string, dir: boolean) => {
    const lower = path.toLowerCase()
  // The directory name is exactly the segment already typed: completing it wouldn't
  // change a single character, so listing it is just noise
    if (dir && lower === q) return
    if (byPath) {
      if (lower.startsWith(q)) return void scored.push({ path, dir, rank: 0 })
      if (lower.includes(q)) return void scored.push({ path, dir, rank: 2 })
      return
    }
    const base = basename(lower)
    if (base.startsWith(q)) return void scored.push({ path, dir, rank: 0 })
    if (base.includes(q)) return void scored.push({ path, dir, rank: 1 })
    if (lower.includes(q)) return void scored.push({ path, dir, rank: 2 })
  }

  for (const dir of dirs) consider(dir, true)
  for (const path of paths) consider(path, false)

  scored.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || (a.path < b.path ? -1 : 1))
  return scored.slice(0, limit).map((one) => item(one.path, one.dir))
}

/**
 * One candidate.
 *
 * `more` here means "append a space after completing" (see apply in commands.ts): after
 * a file completes, you go on to write the next sentence, while after a directory
 * completes you keep drilling into it, and an extra space would only have to be
 * backspaced.
 */
function item(path: string, dir: boolean): CompletionItem {
  return { value: "@" + path, hint: "", ...(dir ? {} : { more: true }) }
}

function byDepth(a: string, b: string): number {
  const depth = countSlashes(a) - countSlashes(b)
  return depth !== 0 ? depth : a.length - b.length || (a < b ? -1 : 1)
}

function countSlashes(path: string): number {
  let n = 0
  for (const char of path) if (char === "/") n++
  return n
}

function basename(path: string): string {
  const at = path.lastIndexOf("/")
  return at === -1 ? path : path.slice(at + 1)
}

/**
 * Derive all intermediate directories from file paths, with trailing slash — that slash
 * is what says "this is a directory".
 */
function directoriesOf(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const path of paths) {
    let at = path.indexOf("/")
    while (at !== -1) {
      seen.add(path.slice(0, at + 1))
      at = path.indexOf("/", at + 1)
    }
  }
  return [...seen]
}

// ───────────────────────────────────────────── scanning

/**
 * Scan the workspace.
 *
 * Use ripgrep if available: it honors .gitignore, so node_modules and dist are naturally
 * not among the candidates — and that is exactly the root cause of "type three letters
 * and four hundred same-name files from node_modules pop up". Without it, fall back to
 * the same walk grep uses (see fs/walk.ts): .gitignore
 * counts there too.
 */
async function scan(root: string): Promise<string[]> {
  const rg = ripgrepPath(root)
  if (rg) {
    const found = await scanWithRipgrep(rg, root)
    if (found) return found
  }
  const out: string[] = []
  for await (const path of walk(root)) {
    out.push(path)
    if (out.length >= MAX_FILES) break
  }
  return out
}

/**
 * If rg fails anywhere along the way (no longer on PATH, broken repo), return undefined
 * so the caller falls back to walking.
 */
async function scanWithRipgrep(rg: string, root: string): Promise<string[] | undefined> {
  try {
    const proc = Bun.spawn([rg, "--no-config", "--files", "--hidden", "--glob=!**/.git/**"], {
      cwd: root,
      env: plainEnv(),
      stdout: "pipe",
      stderr: "ignore",
    })
    const text = await new Response(proc.stdout).text()
    const code = await proc.exited
    // 1 = not a single file (empty repo), still a valid result
    if (code !== 0 && code !== 1) return undefined
    const out: string[] = []
    for (const line of text.split("\n")) {
      const path = line.replaceAll("\\", "/").replace(/^\.\//, "")
      if (path.length === 0) continue
      out.push(path)
      if (out.length >= MAX_FILES) break
    }
    return out
  } catch {
    return undefined
  }
}
