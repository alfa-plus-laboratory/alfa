/**
 * The entries of permission/options.ts against what the programs do. Each of these lines was
 * called quiet once, or would be with one word less in the tables, and writes, starts a
 * program, asks a server or shows a secret file, on GNU, BSD or busybox.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { lookingGitEnv, onlyLooks } from "../src/env/git.ts"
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

const MORE_THAN_LOOKING: Record<string, string[]> = {
  "beginnings of long options, and letters behind each other": ["sort --uniq a.txt", "sort --out=x a.txt", "git log --outp=x", "git show --textc", "du --files0=x", "tree -o x src", "sort -no x a.txt", "sort -uo x a.txt"],
  "a letter pair of git's is none of sort's or diff's: -o writes, -l runs pr": ["sort -uno a.txt", "sort -unormal a.txt", "diff -uall a.txt b.txt"],
  "tree takes the next word as a value and reads on in this one: -o writes": ["tree -Io '*.log' out.txt src", "tree -Po '*' out.txt src", "tree -Lo 2 out.txt src", "tree -aLo 2 out.txt src", "tree -Iold src", "tree -L2o src"],
  "git takes a value only in the same word there, and carries the next one out": ["git diff -U --output=x", "git diff --unified --output=x", "git show -U --show-signature", "git log --format --output=x", "git log -1 --format=%B -U --output=x -s", "git diff -U 3 --output=x"],
  "a value that looks like an option": ["head -n -3 a.txt", "sort -k -o a.txt", "grep -e -f .env a.txt", "git log -S --output=x", "git log --since --output=x", "rg -g --pre=./x x", "grep -A -- x a.txt", "cut -d - -f1 a.txt"],
  "a signature is also checked with a sign before the letter, for sorting, and behind a tag": ["git log -1 '--format=%G?'", "git log -1 '--format=%+G?'", "git log -1 --format=%-GS", "git log -1 '--format=% GK'", "git show -s --format=%+GG", "git log '--pretty=format:%h % GF'", "git branch --list '--format=%(signature)'", "git branch --sort=signature", "git branch --sort=-signature:key", "git branch --sort signature", "git branch -r '--format=%(*signature)'"],
  "git prints a % it can't read and goes on behind it": ["git log '--format=% %G?'", "git log '--format=%+%G?'", "git log '--format=%(x%GS'", "git log '--format=%C(%GS)'", "git log '--format=%<(%GS)'"],
  "a git for every commit": ["git log '--format=%(describe)'", "git show -s '--pretty=%(describe:tags)'", "git branch '--format=%(describe)'"],
  "BSD and musl read no options behind the first file, so the value is a file": ["head a.txt -n .env", "head a.txt -c .env", "tail a.txt -n .env", "cut -f1 a.txt -d .env", "column a.txt -s .env", "nl a.txt -s .env", "sort a.txt -t .env"],
  "BSD's --context takes a value only behind =": ["grep --context . .env", "grep -r --context 3 x"],
  "it shows contents": ["head a.txt .env", "grep . .env", "git diff --cached .env", "git status -v .env", "git status --verbose .env"],
  "the full name comes from the name server": ["hostname -f"],
  "a program that reads or opens the device": ["wc /dev/zero", "md5sum /dev/random", "wc -l /dev/*", "file /dev/tty"],
  "it never ends": ["tail -cf a.txt", "tail -nf a.txt", "rev src", "rev a.txt"],
  "go counts its calls in a file": ["go version"],
  "one of the two secret files is still in it": ["grep -rn x . --exclude=.env", "grep -rn x . --exclude-dir=.env --exclude-dir=java"],
  "*.properties belongs to java": ["rg -t java x", "rg --type=java --hidden x"],
}
/** What people really write, next to all that */
const LOOKS = [
  "git diff -U3", "git diff --unified=0 HEAD", "git log -3 -U1 -p", "git show -M50% HEAD", "git status -uno", "git status -uall --short", "git blame -M -C10 a.txt", "tree -L 2 -I 'old|x' src", "tree -aL 1", "tree -L2 src",
  "git log --format=%h", "git log '--pretty=format:%h %an %ar%d %s'", "git log --graph '--format=%C(auto)%h%d %s %C(bold blue)<%an>%Creset %x09%ad' --date=short", "git show -s --format=%B", "git log --pretty=oneline", "git log '--format=100%% %<(20,trunc)%s|%>>(9)%cr%n%+b'",
  "git branch --sort=-committerdate", "git branch --sort=v:refname", "git branch -a '--format=%(refname:short) %(upstream:track) %(committerdate:relative)'",
  "grep -n x a.txt -A 3", "grep x src -r --include '*.ts'", "grep --context=2 x a.txt", "head a.txt -n 3", "head -c 1k a.txt", "tail -n +2 a.txt", "head -n-1 a.txt", "cut -d- -f1 a.txt", "grep -rn x . --exclude=.env --exclude=credentials.properties", "sort -t , -k 2 a.txt", "wc -l < /dev/null", "cat /dev/null", "git diff --name-only", "git diff --name-status HEAD", "git diff --quiet", "git diff --quiet -- a.txt", "git diff --exit-code", "git diff --cached --name-status", "rg -t ts x src -g '*.ts'",
]
describe("the options of quiet commands", () => {
  beforeAll(() => { put("conf/x.properties"); put("java/credentials.properties") })
  for (const [why, lines] of Object.entries(MORE_THAN_LOOKING)) test(`★ not: ${why}`, () => {
    for (const line of lines) expect([line, quiet(line)]).toEqual([line, false])
  })
  test("and what people write is still quiet", () => {
    for (const line of LOOKS) expect([line, judge(line, root, root)]).toMatchObject([line, { line: "looks" }])
  })

  const withPath = (path: string, check: () => void) => {
    const before = process.env["PATH"]
    process.env["PATH"] = `${path}:${before}`
    try { check() } finally { process.env["PATH"] = before }
  }
  const program = (path: string) => { put(path, "#!/bin/sh\n"); chmodSync(join(root, path), 0o755) }

  test.skipIf(process.platform === "win32")("★ scripts start others by their name: egrep and fgrep grep, shasum perl", () => {
    program("tools/grep"); program("tools2/perl")
    withPath(join(root, "tools"), () => { expect(["grep -E x a.txt", "egrep x a.txt", "fgrep x a.txt", "rev a.txt", "cat a.txt"].map(quiet)).toEqual([false, false, false, false, true]) })
    withPath(join(root, "tools2"), () => { expect(["shasum a.txt", "sha1sum a.txt"].map(quiet)).toEqual([false, true]) })
    expect(quiet("egrep x a.txt")).toBe(true)
  })

  const outside = realpathSync(mkdtempSync(join(tmpdir(), "alfa-outside-")))
  afterAll(() => rmSync(outside, { recursive: true, force: true }))
  const elsewhere = (path: string, text = "#!/bin/sh\n") => { mkdirSync(join(outside, path, ".."), { recursive: true }); writeFileSync(join(outside, path), text, { mode: 0o755 }) }

  test.skipIf(process.platform === "win32")("★ a link in PATH to a file of the project, and one that can't be run in front of the project's", () => {
    program("tools3/tree")
    mkdirSync(join(outside, "links"))
    symlinkSync(join(root, "tools3/tree"), join(outside, "links/tree"))
    withPath(join(outside, "links"), () => { expect(["tree src", "ls src"].map(quiet)).toEqual([false, true]) })
    // The shell passes over a folder and over a file without the right to run it
    elsewhere("plain/tree"); chmodSync(join(outside, "plain/tree"), 0o644)
    mkdirSync(join(outside, "folder/tree"), { recursive: true })
    for (const front of ["plain", "folder"]) withPath(`${join(outside, front)}:${join(root, "tools3")}`, () => { expect([front, quiet("tree src")]).toEqual([front, false]) })
  })

  test.skipIf(process.platform === "win32")("★ a question to a version manager is one for the user, whatever its files are called", () => {
    elsewhere("real/python3", "\x7fELF"); elsewhere("asdf/shims/python3"); elsewhere("scripts/python3"); elsewhere("manager/mise", "\x7fELF"); elsewhere("proto/shims/python3", "\x7fELF"); elsewhere("rustup/rustup", "\x7fELF")
    mkdirSync(join(outside, "links2"))
    symlinkSync("../manager/mise", join(outside, "links2/python3"))
    symlinkSync("../real/python3", join(outside, "links2/python"))
    linkSync(join(outside, "rustup/rustup"), join(outside, "rustup/cargo"))
    const asks = (folder: string, line: string) => { let answer: boolean | undefined; withPath(join(outside, folder), () => { answer = quiet(line) }); return answer }
    for (const folder of ["asdf/shims", "scripts", "proto/shims", "links2"]) expect([folder, asks(folder, "python3 --version")]).toEqual([folder, false])
    expect(asks("rustup", "cargo --version")).toBe(false)
    // The program itself, or an ordinary link to it
    for (const name of ["cargo", "rustc"]) elsewhere(`real/${name}`, "\x7fELF")
    expect([asks("real", "python3 --version && cargo -V || rustc --version"), asks("links2", "python -V")]).toEqual([true, true])
  })

  test.skipIf(process.platform === "win32")("★ a file above the repository says which version, too", () => {
    const repo = join(outside, "above/repo"), judged = () => { let line: string | undefined; withPath(join(outside, "real"), () => { line = judge("python3 --version", repo, repo).line }); return line }
    mkdirSync(join(repo, ".git"), { recursive: true })
    expect(judged()).toBe("looks")
    writeFileSync(join(outside, "above/.tool-versions"), "x")
    expect(judged()).toBeUndefined()
  })
})

describe("what git does on the side", () => {
  const looking = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, env: { ...plainEnv(), ...lookingGitEnv(root) } }).stdout.toString()
  const older = () => { for (const name of ["a.txt", "b.txt"]) utimesSync(join(root, name), 1_600_000_000, 1_600_000_000) }

  test("★ git diff may note the new times of files in its index, and names only what has changed", () => {
    const entries = looking("ls-files", "-s")
    older()
    // Without the refresh all of these were wrong about files that only have a new time
    expect([looking("diff"), looking("diff", "--stat", "HEAD"), looking("diff", "--name-only"), looking("diff", "--name-status")]).toEqual(["", "", "", ""])
    expect(Bun.spawnSync(["git", "diff", "--quiet"], { cwd: root, env: { ...plainEnv(), ...lookingGitEnv(root) } }).exitCode).toBe(0)
    expect(looking("ls-files", "-s")).toBe(entries)
  })

  test("★ an index in two parts, whose shared part gets a new time", () => {
    expect(onlyLooks(root, root)).toBe(true)
    git("update-index", "--split-index")
    expect(onlyLooks(root, root)).toBe(false)
    git("update-index", "--no-split-index")
    for (const name of new Bun.Glob("sharedindex.*").scanSync(join(root, ".git"))) rmSync(join(root, ".git", name))
    expect(onlyLooks(root, root)).toBe(true)
  })

  test("★ the repository's own order of branches can be their signature", () => {
    const config = readFileSync(join(root, ".git/config"), "utf8")
    appendFileSync(join(root, ".git/config"), "[branch]\n\tautoSetupMerge = always\n[branch \"a.b\"]\n\tremote = origin\n\tvscode-merge-base = origin/main\n")
    expect(onlyLooks(root, root)).toBe(true)
    appendFileSync(join(root, ".git/config"), "[branch]\n\tsort = signature\n")
    expect(onlyLooks(root, root)).toBe(false)
    writeFileSync(join(root, ".git/config"), config)
  })
})

describe.skipIf(process.platform === "win32")("names", () => {
  const folder = (name: string, ...files: Array<string | Buffer>) => {
    mkdirSync(join(root, name))
    for (const file of files) writeFileSync(Buffer.concat([Buffer.from(`${join(root, name)}/`), Buffer.from(file)]), "x\n")
  }

  test("★ how many ? a letter takes depends on the locale, so all of them count", () => {
    folder("n1", "-oé", "plain.txt"); folder("n2", "é.pem"); folder("n3", "é.txt", "中文.md")
    for (const line of ["cd n1 && sort ????", "cd n1 && sort ???", "cd n1 && ls -?*", "nl n2/??????", "nl n2/?????", "cat n2/?*m"]) expect([line, quiet(line)]).toEqual([line, false])
    for (const line of ["cat n3/?.txt", "cat n3/??.txt", "ls n3/*", "cat n2/a?????"]) expect([line, quiet(line)]).toEqual([line, true])
  })

  // macOS takes no such names
  test.skipIf(process.platform === "darwin")("★ a name that is no text leads nowhere from here", () => {
    folder("n4", Buffer.from([0x2d, 0x6f, 0xe2, 0x82]), "plain.txt"); folder("n5", Buffer.from([0x61, 0xff]))
    for (const line of ["cd n4 && sort ????", "cat n5/a*", "cat n5/a?", "grep -r x n5", "cp -r n5 n6"]) expect([line, quiet(line)]).toEqual([line, false])
    expect([quiet("cat n4/plain.*"), quiet("ls n5")]).toEqual([true, true])
  })

  test("★ a pipe or a socket is no file to read", () => {
    Bun.spawnSync(["mkfifo", join(root, "pipe")])
    for (const line of ["cat pipe", "grep x pipe", "grep -r x pipe", "wc -l pipe", "head -1 p?pe"]) expect([line, quiet(line)]).toEqual([line, false])
    expect(quiet("ls -l pipe")).toBe(true)
    rmSync(join(root, "pipe"))
  })

  test("★ what cp puts next to its source goes through the links there", () => {
    for (const path of ["x/notes", "x/other", "y/node_modules/p/i.js"]) put(path)
    symlinkSync(tmpdir(), join(root, "notes"))
    const edits = (line: string) => judge(line, root, root).line
    for (const line of ["cp -r x/. .", "cp -r x/. ./", "cp -r ./x/. src/..", "cp -a x/. \"$PWD\"", "cp x/notes .", "cp -r y/. z"]) expect([line, edits(line)]).toEqual([line, undefined])
    for (const line of ["cp x/other .", "cp -r x/. src", "cp -r x z"]) expect([line, edits(line)]).toEqual([line, "edits"])
  })
})
