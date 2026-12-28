/**
 * What alfa reads out of a `find` and a `sed` line, against the programs themselves: random
 * lines, the same ones each time. A file they reach and the reader doesn't name is one that a
 * rule of the user misses.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { filesFound } from "../src/permission/find.ts"
import { sedTouches } from "../src/permission/sed.ts"
import { random } from "./helpers/shell-corpus.ts"

const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-readers-"))), tree = join(dir, "tree")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe.skipIf(process.platform !== "linux")("find", () => {
  beforeAll(() => {
    for (const path of [".env", "a.ts", "A.TS", "src/a.ts", "src/b.js", "src/deep/c.ts", "src/deep/.env", "dist/x.log", "x.log", "internal/plan.txt", "empty/.k"]) {
      mkdirSync(dirname(join(tree, path)), { recursive: true })
      writeFileSync(join(tree, path), path.length > 6 ? "x".repeat(9_000) : "")
    }
    symlinkSync("src", join(tree, "link"))
  })

  test("★ every file it prints is one the reader names, and those named for sure are printed", () => {
    const next = random(11), pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!
    const TESTS = ["-name *.ts", "-iname *.TS", "-name .env", "-name src", "-path ./src/*", "-path */deep/*", "-ipath ./SRC*", "-path ./dist", "-name [ab].ts", "-type f", "-type d", "-type l", "-type f,d", "-size +4", "-empty", "-newer a.ts", "-maxdepth 1", "-mindepth 2", "-prune", "-print", "-name src -prune", "-depth"]
    const one = (deep: number): string[] => { const kind = next(); return deep > 0 && kind < 0.2 ? ["(", ...expression(deep - 1), ")"] : kind < 0.4 ? ["!", ...one(deep - 1)] : pick(TESTS).split(" ") }
    const expression = (deep: number): string[] => { const all = one(deep); for (let more = Math.floor(next() * 4); more > 0; more--) all.push(...(next() < 0.35 ? ["-o"] : next() < 0.3 ? ["-a"] : []), ...one(deep)); return all }
    let sure = 0
    for (let count = 0; count < 400; count++) {
      const args = [...pick([["."], [], ["src"], [".", "src"], ["./"]]), ...expression(2)], ran = Bun.spawnSync(["find", ...args], { cwd: tree })
      if (ran.exitCode !== 0) continue
      const printed = new Set(ran.stdout.toString().split("\n").filter(Boolean).map((path) => resolve(tree, path))), found = filesFound(args, (name) => [resolve(tree, name)])!
      expect([args.join(" "), [...printed].filter((path) => !found.sure.includes(path) && !found.perhaps.includes(path))]).toEqual([args.join(" "), []])
      expect([args.join(" "), found.sure.filter((path) => !printed.has(path))]).toEqual([args.join(" "), []])
      if (found.perhaps.length === 0 && printed.size > 0) sure++
    }
    expect(sure).toBeGreaterThan(100)
  })

  test("what it doesn't know can't be told", () => {
    for (const args of [["-printf", "x"], [".", "-what"], [".", "(", "-name", "a"], [".", "-name"], [".", "-name", "a", ",", "-print"]]) expect([args, filesFound(args, (name) => [resolve(tree, name)])]).toEqual([args, undefined])
  })
})

describe.skipIf(process.platform !== "linux")("sed", () => {
  test("★ a file its script writes is one the reader names, or the script is one it doesn't know", () => {
    const next = random(12), pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!
    const PLACES = ["", "1", "$", "/a/", "/a/,/b/", "1,$", "2~3", "/[/]/", "\\,a,", "1!", "/a\\/b/I", "/x{/", "0,/a/"], JOINTS = [";", "\n", "", " ", "; "]
    const COMMANDS = ["p", "d", "s/a/b/g", "s,a,b,gp", "s/a/b/w F1", "s/a/b/wF2", "s|w F3|r F4|", "s/[/]/x/", "s/a/touch F5/e", "w F6", "wF7", "W F8", "r IN", "e touch F9", "y/ab/wF/", "a text w F10", "a\\\nw F11", "b x", "b x w F12", ": x", "t", "q5", "=", "N;P;D", "{p", "}", "{s/a/b/;p}", "# w F13", "s/a/\\\n/", "s/\\//x/", "sxaxbxw F15"]
    let known = 0
    for (let count = 0; count < 500; count++) {
      const script = Array.from({ length: 1 + Math.floor(next() * 4) }, () => pick(PLACES) + pick(COMMANDS)).join(pick(JOINTS)), at = join(dir, String(count))
      mkdirSync(at)
      writeFileSync(join(at, "IN"), "a\nb\na/b\n")
      Bun.spawnSync(["sed", "-n", "--", script, "IN"], { cwd: at, stdin: "ignore", timeout: 2_000 })
      const made = readdirSync(at).filter((name) => name !== "IN"), read = sedTouches(script)
      if (!read.known) continue
      expect([script, made.filter((name) => !read.writes.includes(name))]).toEqual([script, []])
      known += made.length
    }
    expect(known).toBeGreaterThan(50)
  })

  test("a pattern, a text or a label with a `w` in it writes nothing", () => {
    for (const script of ["s/new/x/", "s|w a|r b|g", "/w x/d", "y/abw/xyz/", "a w x", ":w\nN;bw", "1,/w x/p", "s/a/w b/;s/c/r d/", "# w x\np"]) expect([script, sedTouches(script)]).toEqual([script, { reads: [], writes: [], known: true }])
  })
})
