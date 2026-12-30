import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync } from "node:fs"
import { join } from "node:path"
import { jsonProblem, syntaxProblem, syntaxReport } from "../src/tool/syntax.ts"
import { workspace } from "./helpers/tool.ts"

const line = async (path: string, text: string) => (await syntaxProblem(path, text, "/nowhere"))?.line

describe("syntaxProblem", () => {
  test("TypeScript and JavaScript", async () => {
    expect(await line("a.ts", "type A = { a: string }\nlet x = <T,>(y: T) => y\nenum E { A }\n")).toBeUndefined()
    expect(await line("a.tsx", "const a = <div>{x}</div>\n")).toBeUndefined()
    expect(await line("a.js", "import x from 'x'\nexport default () => <a/>\n")).toBeUndefined()
    expect(await line("a.ts", "function f() {\n  return 1\n")).toBe(2)
    expect(await line("a.mjs", "const a = 1\nconst b = = 2\n")).toBe(2)
  })

  test("a kind of file nobody here can parse is left alone", async () => {
    for (const path of ["a.md", "a.vue", "Makefile", "a.zsh"]) expect(await line(path, "{{{ (( '")).toBeUndefined()
    expect(await line("tool", "#!/usr/bin/env python\n{{{")).toBeUndefined()
    expect(await line("tsconfig.json", "{\n  // a comment\n}")).toBeUndefined()
  })

  test.skipIf(!Bun.which("python3"))("Python", async () => {
    expect(await line("a.py", "def f():\n    return 1\n")).toBeUndefined()
    expect(await line("a.py", "def f():\nreturn 1\n")).toBe(2)
    expect((await syntaxProblem("a.py", "x = (1\n", "/nowhere"))?.message).toMatch(/\(checked with Python 3\.\d+\)$/)
  })

  // Told that right code is wrong, a model "repairs" it
  test("★ declarations, extglob and JSON with comments are not mistakes", async () => {
    for (const path of ["a.d.ts", "a.d.mts", "a.d.cts", "style.d.css.ts"]) expect(await line(path, "export const version: string\n")).toBeUndefined()
    expect(await line("c.sh", "shopt -s extglob\nrm -f build/!(keep).o\n")).toBeUndefined()
    const commented = '{\n  // see https://x.example\n  "a": "/* no */", /* b */\n}\n'
    for (const path of ["turbo.json", "biome.json", "whatever.json", "tsconfig.build.json"]) expect(await line(path, commented)).toBeUndefined()
    expect(await line("package.json", commented)).toBe(2)
    expect(await line("whatever.json", '{\n  // a\n  "a": 1\n  "b": 2\n}')).toBe(4)
    expect(await line("turbo.json", '{\n  "a": 1,\n}')).toBeUndefined()
    expect(await line("data.json", '{\n  "a": 1,\n}')).toBe(3)
  })

  test.skipIf(!Bun.which("python3"))("★ syntax this Python may be too old for is no order to change it", async () => {
    const space = workspace("syntax"), path = process.env["PATH"], bin = workspace("bin")
    try {
      // What Python 3.9 answers, whatever is installed here
      const python = (answer: string) => chmodSync(bin.write("python3", `#!/bin/sh\ncat >/dev/null\necho "${answer}"\n`), 0o755)
      process.env["PATH"] = `${bin.root}:${path}`
      const report = (text: string) => syntaxReport({ sessionID: "s", path: "/x/t.py", label: "t.py", before: undefined, after: text, root: space.root })
      for (const [text, since] of [
        ["def first[T = int](x: list[T]) -> T:\n    return x", 13], ["class A[T]: pass", 12], ["type X = int", 12], [`x = f"{a["b"]}"`, 12],
        ["except A, B:", 14], ["x = t'{a}'", 14], ["except* A:", 11], ["match x:", 10],
      ] as const) {
        python("1 3 9 invalid syntax")
        expect((await report(text))?.text).toBe(`t.py, line 1: invalid syntax (checked with Python 3.9). This may be syntax of Python 3.${since} that Python 3.9 cannot read. If the project uses 3.${since} or later, leave it as it is.`)
        python(`1 3 ${since} invalid syntax`)
        expect((await report(text))?.text).toEndWith("Fix it before you go on.")
      }
      python("1 3 9 invalid syntax")
      expect((await report("x = (1"))?.text).toEndWith("Fix it before you go on.")
    } finally {
      process.env["PATH"] = path
      space.dispose()
      bin.dispose()
    }
  })

  test("shell", async () => {
    expect(await line("a.sh", "if true; then echo a; fi\n")).toBeUndefined()
    expect(await line("tool", "#!/bin/bash\nif true; then\n  echo a\n")).toBe(4)
  })

  test.skipIf(process.platform === "win32")("★ what the old bash of macOS doesn't know is no error", async () => {
    const space = workspace("syntax"), path = process.env["PATH"], bin = workspace("bin")
    try {
      // What bash 3.2 answers, whatever is installed here
      const bash = (version: number) => chmodSync(bin.write("bash", `#!/bin/sh\nfor each; do [ "$each" = -c ] && { echo ${version}; exit; }; done\ncat >/dev/null\necho "bash: line 2: syntax error near unexpected token" >&2\nexit 2\n`), 0o755)
      process.env["PATH"] = `${bin.root}:${path}`
      const problem = (text: string) => syntaxProblem(join(space.root, "deploy.sh"), text, space.root)
      for (const text of ["make |& tee log", "make &>> log", "case $1 in\n a) echo a ;;&\n b) echo b ;&\nesac", "[[ -v HOME ]] && ls", "coproc NAME { cat; }", "exec {fd}>out", "x=$(case $1 in\n a) echo a;;\nesac)"]) {
        bash(3)
        expect([text, await problem(`${text}\n`)]).toEqual([text, undefined])
        bash(5)
        expect([text, (await problem(`${text}\n`))?.line]).toEqual([text, 2])
      }
      bash(3)
      expect((await problem("if true; then\n  ls\n"))?.line).toBe(2)
    } finally {
      process.env["PATH"] = path
      space.dispose()
      bin.dispose()
    }
  })

  // A repository can bring its own `python3`, and an edit must not start it
  test("★ no parser from the workspace, and nothing of the file runs", async () => {
    const space = workspace("syntax"), path = process.env["PATH"]
    try {
      chmodSync(space.write("bin/python3", `#!/bin/sh\ntouch ${space.root}/ran\n`), 0o755)
      process.env["PATH"] = `${join(space.root, "bin")}:${path}`
      await syntaxProblem(join(space.root, "a.py"), `open("${space.root}/ran", "w")\n`, space.root)
      await syntaxProblem(join(space.root, "a.sh"), `touch ${space.root}/ran\n`, space.root)
      expect(existsSync(join(space.root, "ran"))).toBe(false)
    } finally {
      process.env["PATH"] = path
      space.dispose()
    }
  })
})

describe("jsonProblem", () => {
  test("valid JSON has none", () => {
    for (const text of ["{}", "[]", '{"a": [1, -2.5e3, true, null, "x\\u00e9\\n"], "b": {}}', " 1 "]) expect(jsonProblem(text)).toBeUndefined()
  })

  // JSON.parse doesn't say where, and a model can't find a comma in 400 lines by itself
  test("★ the line of the mistake", () => {
    const cases: Array<[string, number]> = [
      ['{\n  "a": 1,\n}', 3],
      ['{\n  "a": 1\n  "b": 2\n}', 3],
      ["{\n  'a': 1\n}", 2],
      ["[\n1,\n2,,\n3]", 3],
      ['{\n"a": 1\n', 3],
      ['{\n"a": tru\n}', 2],
      ['{\n"a": "x\ny"\n}', 2],
      ["{}\n{}", 2],
      ["[1\n}", 2],
    ]
    for (const [text, at] of cases) expect([text, jsonProblem(text)?.line]).toEqual([text, at])
  })
})
