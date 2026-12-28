/**
 * The entries of permission/options.ts against what the programs do. Each line in FAILING is
 * called quiet and still writes, starts a program, asks a server or shows a secret file, on
 * GNU, BSD or busybox. `test.failing` turns red as soon as one is fixed: then it moves up.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { lookingGitEnv } from "../src/env/git.ts"
import { plainEnv } from "../src/env/whitelist.ts"
import { judge } from "../src/permission/quiet.ts"

const root = realpathSync(mkdtempSync(join(tmpdir(), "alfa-tables-")))
const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root })
const put = (path: string, text = "x\n") => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text) }
beforeAll(() => {
  for (const path of ["a.txt", "b.txt", ".env", "src/a.ts"]) put(path)
  git("init", "-q"); git("add", "a.txt", "b.txt", "src"); git("commit", "-qm", "first")
})
afterAll(() => rmSync(root, { recursive: true, force: true }))
const quiet = (line: string) => judge(line, root, root).line !== undefined

const HOLDS = [
  "sort --uniq a.txt", "sort --out=x a.txt", "git log --outp=x", "git show --textc", "du --files0=x", "tree -o x src", "sort -no x a.txt",
  "sort -uo x a.txt", "git log -1 '--format=%G?'", "git branch --list '--format=%(signature)'", "head a.txt .env", "grep . .env", "git diff --cached .env",
]
const FAILING: Record<string, string[]> = {
  "a letter pair of git's is none of sort's or diff's: -o writes, -l runs pr": ["sort -uno a.txt", "sort -unormal a.txt", "diff -uall a.txt b.txt"],
  "tree takes the next word as a value and reads on in this one: -o writes": ["tree -Io '*.log' out.txt src", "tree -Po '*' out.txt src", "tree -Lo 2 out.txt src", "tree -aLo 2 out.txt src"],
  "a signature is also checked with a sign before the letter, for sorting, and behind a tag": ["git log -1 '--format=%+G?'", "git log -1 --format=%-GS", "git log -1 '--format=% GK'", "git show -s --format=%+GG", "git branch --sort=signature", "git branch --sort=-signature:key", "git branch -r '--format=%(*signature)'"],
  "BSD and musl read no options behind the first file, so the value is a file": ["head a.txt -n .env", "head a.txt -c .env", "tail a.txt -n .env", "cut -f1 a.txt -d .env", "column a.txt -s .env"],
  "BSD's --context takes a value only behind =": ["grep --context . .env"],
  "with -v it shows contents": ["git status -v .env", "git status --verbose .env"],
  "the full name comes from the name server": ["hostname -f"],
  "a program that reads or opens the device": ["wc /dev/zero", "md5sum /dev/random"],
}
describe("the options of quiet commands", () => {
  for (const line of HOLDS) test(line, () => { expect(quiet(line)).toBe(false) })
  for (const [why, lines] of Object.entries(FAILING)) describe(why, () => {
    for (const line of lines) test.failing(line, () => { expect(quiet(line)).toBe(false) })
  })

  test.failing("egrep and fgrep are scripts that start grep by its name", () => {
    put("tools/grep", "#!/bin/sh\n"); chmodSync(join(root, "tools/grep"), 0o755)
    const path = process.env["PATH"]
    process.env["PATH"] = `${join(root, "tools")}:${path}`
    try { expect(quiet("grep -E x a.txt")).toBe(false); expect(quiet("egrep x a.txt")).toBe(false) } finally { process.env["PATH"] = path }
  })

  test.failing("git diff leaves the index alone", () => {
    const index = join(root, ".git/index"), before = readFileSync(index)
    for (const name of ["a.txt", "b.txt"]) utimesSync(join(root, name), 1_600_000_000, 1_600_000_000)
    expect(quiet("git diff")).toBe(true)
    Bun.spawnSync(["git", "diff"], { cwd: root, env: { ...plainEnv(), ...lookingGitEnv(root) } })
    expect(readFileSync(index).equals(before)).toBe(true)
  })

  for (const file of [".config/mise.toml", ".config/mise/config.toml", ".miserc.toml", ".volta/hooks.json", "aqua.yaml", "pyproject.toml"]) test.failing(`a version manager goes by ${file}`, () => {
    put(file)
    try { expect(quiet("python3 --version")).toBe(false) } finally { rmSync(join(root, file)) }
  })
})
