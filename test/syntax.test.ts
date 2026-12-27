import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync } from "node:fs"
import { join } from "node:path"
import { jsonProblem, syntaxProblem } from "../src/tool/syntax.ts"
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

  test("shell", async () => {
    expect(await line("a.sh", "if true; then echo a; fi\n")).toBeUndefined()
    expect(await line("tool", "#!/bin/bash\nif true; then\n  echo a\n")).toBe(4)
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
