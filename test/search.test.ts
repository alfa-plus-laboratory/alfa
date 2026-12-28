/**
 * grep and glob: what is found, what is left out, and that nobody is asked per file.
 *
 * ★ Every search runs with ripgrep and with the TypeScript version, where ripgrep is
 *   installed. The two have to agree, or the agent behaves differently on another machine.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, unlinkSync, utimesSync } from "node:fs"
import { join } from "node:path"
import { contextLimits } from "../src/agent/limits.ts"
import { grep as search, grepFallback } from "../src/fs/ripgrep.ts"
import { hasSecretName } from "../src/permission/auto/secrets.ts"
import { PermissionGate } from "../src/permission/gate.ts"
import type { PermissionRules } from "../src/permission/user-rules.ts"
import type { AskInput } from "../src/tool/types.ts"
import { pathGlob } from "../src/fs/glob.ts"
import { isIgnored, parseIgnore, walk } from "../src/fs/walk.ts"
import { DEFAULTS } from "../src/permission/rules.ts"
import { GlobTool } from "../src/tool/glob.ts"
import { GrepTool } from "../src/tool/grep.ts"
import { failure, workspace, type Workspace } from "./helpers/tool.ts"

let space: Workspace
beforeAll(() => {
  space = workspace("search")
  const files: Record<string, string> = {
    ".gitignore": "ignored/\n*.log\n!keep.log\n",
    ".env": "KEY=synthetic TODO\n",
    "certs/server.pem": "TODO synthetic\n",
    "src/app.ts": "export const y = 1 // TODO\r\nfoo\r\n  Todo(中文)\r\n",
    "ignored/z.ts": "TODO ignored\n",
    "build/tool.ts": "TODO real source in build/\n",
    "a.log": "TODO",
    "keep.log": "TODO keep",
    "node_modules/x/i.js": "TODO dep",
    ".github/ci.yml": "TODO ci",
    "a b/-x.ts": "TODO dash",
    "big.json": Array.from({ length: 150 }, (_, i) => `{"k":${i},"needle":"${"x".repeat(4_000)}","z":"needle2"}`).join("\n"),
    "bin.dat": "needle\u0000needle",
    "gen/.gitignore": "*\n",
    "gen/api.js": "export const TODO = 1\n",
    "app/[id]/page.tsx": "export default TODO\n",
    "src/view.tsx": "const TODO = <b/>\n",
  }
  for (const [path, content] of Object.entries(files)) space.write(path, content)
})
afterAll(() => space.dispose())

const SKIPPED = "(not searched, because they may hold secrets or a rule closes them: .env, certs/server.pem; if you need one, call read on it)"
const small = { limits: contextLimits({ context: 32_000, output: 8_000 }) }
const grep = async (args: { pattern: string; path?: string; include?: string }, over = {}) => (await GrepTool.execute(args, space.ctx(over))).output

for (const engine of ["ripgrep", "fallback"] as const) {
  describe.skipIf(engine === "ripgrep" && !Bun.which("rg"))(`grep with ${engine}`, () => {
    const before = process.env["ALFA_NO_RG"]
    beforeAll(() => {
      process.env["ALFA_NO_RG"] = engine === "ripgrep" ? "" : "1"
    })
    afterAll(() => {
      if (before === undefined) delete process.env["ALFA_NO_RG"]
      else process.env["ALFA_NO_RG"] = before
    })

    test("★ asks once, for the search; files that may hold secrets are left out and named", async () => {
      space.asked.length = 0
      const result = await GrepTool.execute({ pattern: "TODO" }, space.ctx())
      expect(result.metadata["engine"]).toBe(engine)
      expect(space.asked.map((one) => one.permission)).toEqual(["grep"])
      const lines = result.output.split("\n")
      expect(lines.pop()).toBe(SKIPPED)
      expect(lines.filter((line) => line.endsWith(":")).toSorted()).toEqual([".github/ci.yml:", "a b/-x.ts:", "app/[id]/page.tsx:", "build/tool.ts:", "keep.log:", "src/app.ts:", "src/view.tsx:"])
      expect(result.output).not.toContain("synthetic")
      expect(result.output).toContain("src/app.ts:\n1: export const y = 1 // TODO\n")
    })

    // Naming a file only when it matches would tell, one search at a time, what is in it
    test("★ they are named whether or not they contain the pattern", async () => {
      expect(await grep({ pattern: "nowhere-in-here" })).toContain(SKIPPED)
      expect(await grep({ pattern: "synthetic", path: ".env" })).toBe("(not searched, because they may hold secrets or a rule closes them: .env; if you need one, call read on it)")
      expect(await grep({ pattern: "nope", path: ".env" })).toBe(await grep({ pattern: "synthetic", path: ".env" }))
    })

    test("a rule that forbids reading a file also keeps it out of a search", async () => {
      expect(await grep({ pattern: "TODO", include: "*.yml" }, { mayRead: (path: string) => !path.endsWith("ci.yml") })).toContain("a rule closes them: .github/ci.yml")
    })

    test("★ the user's rules about reading hold for a search, in both directions", async () => {
      const search = async (rules: PermissionRules, args: { pattern: string; path?: string }) => {
        const gate = new PermissionGate(async () => { throw new Error("asked") }, { root: space.root, rules: [rules] })
        return (await GrepTool.execute(args, space.ctx({ ask: (input) => gate.ask(input), mayRead: (path, real) => gate.mayRead(path, real) }))).output
      }
      const closed = await search({ deny: ["Read(src/**)"] }, { pattern: "TODO" })
      expect(closed).toContain("a rule closes them: .env, certs/server.pem, src/app.ts, src/view.tsx")
      expect(closed).not.toContain("export const y")
      expect(await failure(search({ deny: ["Read(src/**)"] }, { pattern: "TODO", path: "src" }))).toContain("is set to deny")
      expect(await failure(GlobTool.execute({ pattern: "*.ts", path: "src" }, space.ctx({ ask: (input) => new PermissionGate(async () => "once", { root: space.root, rules: [{ deny: ["Read(src/**)"] }] }).ask(input) })))).toContain("is set to deny")
      expect(await search({ allow: ["Read(.env)"] }, { pattern: "synthetic" })).toContain(".env:\n1: KEY=synthetic TODO")
      // An ask leaves them out as well, and nobody is asked for a search that would find nothing
      for (const path of ["src", "src/app.ts"]) expect(await search({ ask: ["Read(src/**)"] }, { pattern: "TODO", path })).toMatch(/^\(not searched, because they may hold secrets or a rule closes them: src\/app\.ts.*call read on it\)$/)
    })

    test("(?i), a POSIX class, and what the pattern doesn't say", async () => {
      expect(await grep({ pattern: "(?i)todo", path: "src/app.ts" })).toBe("src/app.ts:\n1: export const y = 1 // TODO\n3:   Todo(中文)")
      expect(await grep({ pattern: "[[:alpha:]]+ ignored", path: "ignored" })).toBe("ignored/z.ts:\n1: TODO ignored")
      // The end of a line, also in a file with \r\n
      expect(await grep({ pattern: "foo$", path: "src/app.ts" })).toBe("src/app.ts:\n2: foo")
    })

    test("a pattern that can't be read comes back escaped, ready to use", async () => {
      expect(await failure(grep({ pattern: "foo(" }))).toMatch(/^The pattern foo\( is not a valid regular expression: .+\. To search for this exact text, use foo\\\($/s)
    })

    test("no match says what to try next, and which folders were not searched", async () => {
      expect(await grep({ pattern: "zz.yy.xx" })).toStartWith("No match for zz.yy.xx in the workspace. To search for this exact text, use zz\\.yy\\.xx")
      const none = await grep({ pattern: "Zebra", include: "*.ts" })
      expect(none).toStartWith("No match for Zebra in the workspace, in files *.ts. Try (?i) in front to ignore case, or a shorter word.")
      expect(none).toContain("(not searched: node_modules; give one as path to search it)")
    })

    test("a folder named as path is searched although .gitignore excludes it", async () => {
      expect(await grep({ pattern: "TODO", path: "ignored" })).toBe("ignored/z.ts:\n1: TODO ignored")
      expect(await grep({ pattern: "TODO", path: "node_modules" })).toBe("node_modules/x/i.js:\n1: TODO dep")
    })

    test("include takes a name at any depth, and a path", async () => {
      expect(await grep({ pattern: "TODO", include: "*.log" })).toBe("keep.log:\n1: TODO keep")
      expect(await grep({ pattern: "TODO", include: "src/**/*.ts" })).toStartWith("src/app.ts:\n1: ")
    })

    // Each of these was answered with "No match", which a model takes as proof
    test("★ include as models write it: lists, a bare ending, a leading !, a folder in brackets", async () => {
      const files = async (include: string, path?: string) => (await grep({ pattern: "TODO", include, ...(path ? { path } : {}) })).split("\n").filter((line) => line.endsWith(":")).map((line) => line.slice(0, -1))
      for (const include of ["*.ts,*.tsx", "*.ts *.tsx", "*.ts, *.tsx", ".ts,.tsx", "*.{ts,tsx}"]) {
        expect([include, await files(include)]).toEqual([include, ["a b/-x.ts", "app/[id]/page.tsx", "build/tool.ts", "src/app.ts", "src/view.tsx"]])
      }
      expect(await files(".ts", "src")).toEqual(["src/app.ts"])
      expect(await files("!*.ts", "src")).toEqual(["src/view.tsx"])
      expect(await files("src/*,!*.ts")).toEqual(["src/view.tsx"])
      expect(await files("src/")).toEqual(["src/app.ts", "src/view.tsx"])
      expect(await files("app/[id]/*.tsx")).toEqual(["app/[id]/page.tsx"])
      expect(await files("a b/*.ts")).toEqual(["a b/-x.ts"])
    })

    test("★ where no file was searched it doesn't say that there is no match", async () => {
      expect(await grep({ pattern: "TODO", include: "*.rs" })).toStartWith("Nothing was searched: no file in the workspace fits include *.rs. It is a glob for the name or the path, such as *.ts or src/**/*.ts.")
      expect(await grep({ pattern: "KEY", include: ".env" })).toStartWith("(not searched, because they may hold secrets or a rule closes them: .env; if you need one, call read on it)")
    })

    test.skipIf(process.platform === "win32")("a named pipe is refused instead of waited for", async () => {
      const pipe = workspace("pipe")
      try {
        Bun.spawnSync(["mkfifo", join(pipe.root, "p")])
        expect(await failure(GrepTool.execute({ pattern: "x", path: "p" }, pipe.ctx()))).toBe("p is not a regular file or a folder, so there is nothing to search.")
      } finally { pipe.dispose() }
    })

    test("★ files that .gitignore excludes are searched when there are no others", async () => {
      expect(await grep({ pattern: "TODO", path: "gen", include: "*.js" })).toBe("gen/api.js:\n1: export const TODO = 1\n(.gitignore excludes these files; there were no others to search)")
      expect(await grep({ pattern: "zebra", path: "gen" })).toEndWith("(.gitignore excludes these files; there were no others to search)")
    })

    test("★ a pattern over several lines is refused with a line to search for", async () => {
      expect(await failure(grep({ pattern: "foo\\(\\) \\{\\n  return" }))).toBe("Nothing was searched: a pattern matches within one line, and this one has a line break. Search for one of its lines, such as foo\\(\\) \\{, and read the file from there.")
      expect(await failure(grep({ pattern: "a(b\nreturn x" }))).toContain("such as return x, and")
      expect(await grep({ pattern: "y = 1[^\\n]*TODO\n", path: "src/app.ts" })).toBe("src/app.ts:\n1: export const y = 1 // TODO")
      expect(await grep({ pattern: "C:\\\\new", path: "src/app.ts" })).toStartWith("No match")
    })

    // All of the listing came at once, and three seconds passed before esc was heard
    test("★ the screen gets its turn while many files are looked at", async () => {
      for (let i = 0; i < 200; i++) space.write(`crowd/f${i}.txt`, "")
      let ticks = 0, seen = 0, first = 0
      const timer = setInterval(() => { ticks++ }, 1)
      try {
        await search({ cwd: join(space.root, "crowd"), root: space.root, pattern: "x", limit: 10, skip: () => {
          first ||= ticks + 1
          for (const end = performance.now() + 0.5; performance.now() < end;) { /* a slow look at one file */ }
          return ++seen < 0
        } })
      } finally { clearInterval(timer) }
      expect(seen).toBe(200)
      expect(ticks - first).toBeGreaterThan(2)
    })

    test("each file comes with where it really is, so that nobody has to ask the disk again", async () => {
      const asked: Array<[string, string | undefined]> = [], link = join(space.root, "crowd-link")
      space.write("crowded/one.txt", "")
      symlinkSync(join(space.root, "crowded"), link)
      await grep({ pattern: "x", path: "crowd-link" }, { mayRead: (path: string, real?: string) => { asked.push([path, real]); return true } })
      expect(asked).toEqual([[join(link, "one.txt"), join(space.root, "crowded/one.txt")]])
      unlinkSync(link)
    })

    // 100 matches in a minified file were 300,000 characters
    test("★ long lines are cut around the match, and the whole result fits the window", async () => {
      const result = await GrepTool.execute({ pattern: "needle2" }, space.ctx(small))
      expect(result.metadata["matches"]).toBe(40)
      expect(result.metadata.truncated).toBe(true)
      expect(result.output).toContain("(first 40 matches, there are more: narrow the pattern, path or include)")
      const line = result.output.split("\n")[1]!
      expect(line.length).toBeLessThan(230)
      expect(line).toContain("needle2")
    })

    test("a file that isn't there is an error, not an empty result", async () => {
      expect(await failure(grep({ pattern: "x", path: "nope" }))).toStartWith("File not found: nope")
    })
  })
}

test.skipIf(!Bun.which("rg"))("★ both engines return the same matches", async () => {
  for (const pattern of ["TODO", "(?i)todo", "\\bfoo\\b", "^\\s+T", "[^a-z]{3}", "中.", "\\d+\"?,\"needle", "TODO|foo$", "foo(?!\\s)", "^foo$", "(?<!x)TODO\\s?$"]) {
    const options = { cwd: space.root, root: space.root, pattern, limit: 1_000, lineChars: 80 }
    const [one, other] = [await search(options), await grepFallback(options)]
    expect(one.engine).toBe("ripgrep")
    const sorted = (matches: typeof one.matches) => matches.map((match) => `${match.path}:${match.line}:${match.text}`).toSorted()
    expect([pattern, sorted(one.matches)]).toEqual([pattern, sorted(other.matches)])
  }
})

describe("glob", () => {
  const glob = async (pattern: string, over = {}, path?: string) => (await GlobTool.execute({ pattern, ...(path ? { path } : {}) }, space.ctx(over))).output

  test("newest first, .gitignore respected, and the name of a secret file is no secret", async () => {
    utimesSync(join(space.root, "build/tool.ts"), new Date(), new Date(Date.now() + 60_000))
    const lines = (await glob("**/*.ts")).split("\n")
    expect(lines[0]).toBe("build/tool.ts")
    expect(lines.toSorted()).toEqual(["a b/-x.ts", "build/tool.ts", "src/app.ts"])
    expect(await glob("**/*.pem")).toBe("certs/server.pem")
  })

  test("★ a file that a rule closes is counted, whether the pattern or the folder names it", async () => {
    for (const rules of [{ deny: ["Read(src/**)"] }, { ask: ["Read(src/**)"] }]) {
      const gate = new PermissionGate(async () => { throw new Error("asked") }, { root: space.root, rules: [rules] }), over = { ask: (input: AskInput) => gate.ask(input), mayRead: gate.mayRead, closedBy: gate.closedBy }
      expect(await glob("src/**", over)).toBe("(not named because of the user's rule Read(src/**): 2)")
      expect((await glob("**/*.ts", over)).split("\n").toSorted()).toEqual(["(not named because of the user's rule Read(src/**): 1)", "a b/-x.ts", "build/tool.ts"])
      expect(await glob("**/*.pem", over)).toBe("certs/server.pem")
    }
  })

  test("what only .gitignore hides is found, and said to be excluded", async () => {
    expect(await glob("ignored/*")).toBe("ignored/z.ts\n(.gitignore excludes these)")
    expect(await glob("node_modules/**/*.js")).toBe("node_modules/x/i.js")
  })

  test("★ a folder in brackets, and a list", async () => {
    expect(await glob("app/[id]/*.tsx")).toBe("app/[id]/page.tsx")
    expect((await glob("src/*.ts,src/*.tsx")).split("\n").toSorted()).toEqual(["src/app.ts", "src/view.tsx"])
  })

  test("none, and more than fit", async () => {
    expect(await glob("z.ts")).toBe("No file matches z.ts under the workspace. A name in any folder needs **/ in front.")
    expect(await glob("**/none.*")).toBe("No file matches **/none.* under the workspace.")
    for (let i = 0; i < 60; i++) space.write(`many/f${String(i).padStart(2, "0")}.txt`, "")
    expect((await glob("many/*", small)).split("\n").at(-1)).toBe("(the newest 40 of 60: narrow the pattern to see others)")
  })

  test("a pattern can't leave the folder, and an absolute one inside it works", async () => {
    expect(await glob("../../etc/host*")).toStartWith("No file matches")
    expect((await glob(`${space.root}/src/a*.ts`))).toBe("src/app.ts")
  })
})

test("★ pathGlob goes only into folders that can hold a match", () => {
  const cases: Array<[string, string[], string[]]> = [
    ["pkg3/src/**/*.ts", ["pkg3", "pkg3/src", "pkg3/src/a/b"], ["pkg4", "pkg3/lib"]],
    ["*.ts", [], ["src"]],
    ["a/*/c.ts", ["a", "a/x"], ["b", "a/x/y"]],
    ["{a/b,c}/d.ts", ["a", "c"], []],
    ["src/**", ["src", "src/x"], ["lib"]],
    ["app/[id]/*", ["app", "app/[id]"], ["app/x"]],
    ["**/*.py", ["any/where"], []],
    ["a/*.ts,b/*.ts", ["a", "b"], ["c"]],
  ]
  for (const [pattern, yes, no] of cases) {
    const { into } = pathGlob(pattern)
    expect([pattern, yes.filter(into), no.filter(into)]).toEqual([pattern, yes, []])
  }
})

describe("walk", () => {
  test("a link to a folder above is not followed", async () => {
    const other = workspace("walk")
    try {
      other.write("a/b.txt", "")
      symlinkSync(other.root, join(other.root, "a/loop"))
      const found: string[] = []
      for await (const path of walk(other.root, {})) found.push(path)
      expect(found.filter((path) => path.endsWith("b.txt"))).toEqual(["a/b.txt"])
    } finally { other.dispose() }
  })

  test("the .gitignore of a folder above counts inside a repository, and .git is never entered", async () => {
    const other = workspace("walk")
    try {
      mkdirSync(join(other.root, ".git"))
      other.write(".git/config", "")
      other.write(".gitignore", "*.gen\n/sub/top.txt\n")
      other.write("sub/a.gen", ""); other.write("sub/top.txt", ""); other.write("sub/kept.txt", ""); other.write("sub/.gitignore", "deep/\n!special.gen\n")
      other.write("sub/special.gen", ""); other.write("sub/deep/x.txt", "")
      const found: string[] = []
      for await (const path of walk(join(other.root, "sub"), {})) found.push(path)
      expect(found.toSorted()).toEqual([".gitignore", "kept.txt", "special.gen"])
      const all: string[] = []
      for await (const path of walk(other.root, { ignored: true })) all.push(path)
      expect(all).not.toContain(".git/config")
      expect(all).toContain("sub/deep/x.txt")
    } finally { other.dispose() }
  })

  test("the rules of .gitignore", () => {
    const rules = parseIgnore("# c\n\nfoo\n/bar\nbaz/\na/**/z\n*.o\n!keep.o\n\\#hash\nend \nq?r\n[ab].x\n")
    const cases: Array<[string, boolean, boolean]> = [
      ["foo", false, true], ["x/foo", false, true], ["bar", false, true], ["x/bar", false, false],
      ["baz", false, false], ["baz", true, true], ["a/z", false, true], ["a/b/c/z", false, true],
      ["m.o", false, true], ["keep.o", false, false], ["#hash", false, true], ["end", false, true],
      ["qxr", false, true], ["q/r", false, false], ["a.x", false, true], ["c.x", false, false],
    ]
    for (const [path, folder, ignored] of cases) expect([path, folder, isIgnored(path, folder, [{ rules, prefix: "", cut: 0 }])]).toEqual([path, folder, ignored])
  })
})

test("hasSecretName: the names read asks about, in any case, and account files", () => {
  for (const path of [".env", "a/.env.local", ".ENV", "certs/server.pem", "id_rsa", "config/credentials.json", "/home/someone/.ssh/config", "/home/someone/.aws/credentials"]) expect([path, hasSecretName(path)]).toEqual([path, true])
  for (const { pattern } of DEFAULTS.filter((rule) => rule.permission === "read" && rule.action === "ask")) expect([pattern, hasSecretName(`x/${pattern.replaceAll("*", "q")}`)]).toEqual([pattern, true])
  for (const path of ["src/env.ts", ".env.example", "README.md", "src/keyboard.ts"]) expect([path, hasSecretName(path)]).toEqual([path, false])
})
