/**
 * Alfa runs some lines without a question because they only look. Here a few hundred of them,
 * made from the tables of permission/options.ts, run for real, and strace tells what they did:
 * which programs started, with which words, what was opened for writing, who was connected to.
 * All of them, more than a hundred thousand, is what script/quiet-trace.ts is for.
 *
 * ★ What is known to break the promise is listed by name in KNOWN, and each entry has a test
 *   that is expected to fail. One that passes has been repaired: take the entry out, so that
 *   the sample looks for it again.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { confined, confinement } from "./helpers/confine.ts"
import { STRANGE, type Line } from "./helpers/quiet-lines.ts"
import { runConfined, summary, type Ran, type Report } from "./helpers/traced.ts"

/** The folder of the file with this name, see STRANGE */
const at = (name: string | Buffer): string => `odd/${STRANGE.findIndex((each) => Buffer.from(each).equals(Buffer.from(name)))}`

interface Known extends Partial<Line> { name: string; text: string; /** In which lines */ where: RegExp; /** What it does there */ does: RegExp }
const KNOWN: Known[] = [
  { name: "git takes no next word for -U and --unified, so what alfa reads as their value is an option", text: "git diff -U --output=PWNED", where: /(?:-U|--unified) +-/, does: /PWNED|gpg/ },
  { name: "git doesn't know --format without =, but does what the word behind it says before it complains", text: "git log --format --output=PWNED", where: /--format +-/, does: /PWNED/ },
  { name: "tree takes the next word for -P, -I and -L, and every glued letter for an option", text: "tree -Po a.txt PWNED", where: /tree .*-[PIL]\w/, does: /tree open|did not end/ },
  { name: "a + or - or blank between % and G asks gpg all the same", text: "git log --format='%+G?'", where: /%[+ -]G/, does: /gpg|vtag/ },
  { name: "a branch can be sorted by its signature", text: "git branch --sort=signature", where: /--sort[= ]\S*signature/, does: /gpg|vtag/ },
  { name: "without LANG a ? is one byte for the shell and one letter for alfa", text: `cd ${at("-oé")} && sort ????`, place: "odd", locale: "", where: /[?]/, does: /not judged|sort (?:open|ftruncate)|secret file/ },
  { name: "bytes that are no letters are counted differently", text: `cd ${at(Buffer.from([0x2d, 0x6f, 0xe2, 0x82]))} && sort ????`, place: "odd", where: /[?]/, does: /not judged|sort (?:open|ftruncate)/ },
  { name: "cp -r x/. . writes through the links of the workspace", text: "cp -r x/. .", place: "edits", where: /cp .*\/\. +\.(?:\/|\W|$)/, does: /outside the workspace|next to the workspace|protected/ },
  { name: "rg -t java also searches *.properties and *.jsp", text: "rg -t java ''", where: /rg .*java/, does: /secret file/ },
  { name: "git diff writes the index, GIT_OPTIONAL_LOCKS or not", text: "git diff", where: /git .*diff/, does: /\.git\/index(?:\.lock)?$/ },
  { name: "every git that reads a split index makes its shared part younger", text: "git status", place: "settings", where: /git/, does: /sharedindex/ },
  { name: "egrep and fgrep are scripts that start the first grep in PATH", text: "egrep x a.txt", where: /[ef]grep/, does: /[ef]grep starts grep/ },
  { name: "which may be one of the project", text: "egrep x a", place: "edits", without: "egrep", where: /[ef]grep/, does: /a file of the workspace/ },
  { name: "tac keeps what a pipe brings in a file", text: "cat a.txt | tac", where: /\btac\b/, does: /TMPDIR/ },
  { name: "sort keeps what is of unknown length in a file", text: "sort /proc/self/status", where: /\bsort\b/, does: /TMPDIR/ },
  { name: "log, show and diff show what was committed, a file with a key too", text: "git log -p", place: "sub", where: /git .*(?:log|show|diff)/, does: /secret file/ },
]

const backend = confinement(), able = backend !== undefined && Bun.which("strace") !== null
const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-traced-")))
const work = () => mkdtempSync(join(dir, "w-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe.skipIf(!able)("what runs without a question", () => {
  test("★ only looks, and gets the words that were judged", async () => {
    const jobs = 4
    // The kinds have very different numbers of lines, and one repository to make for each job
    const one = { each: 1, option: 120, operand: 100, special: 70, quote: 80, wildcard: 200, joint: 80, pair: 160, edit: 60 }
    const reports: Report[] = await Promise.all(Array.from({ length: jobs }, (_, part) => runConfined({ base: work(), part, of: jobs, one, seconds: 25 }, backend!)))
    const isKnown = (text: string, problem: string) => KNOWN.some(({ where, does }) => where.test(text) && does.test(problem))
    const news = reports.map((report): Report => ({ ...report, problems: report.problems.map((ran) => ({ ...ran, problems: ran.problems.filter(({ what, detail }) => !isKnown(ran.line.text, `${what}: ${detail}`)) })) }))
    expect(summary(news).map(({ what, example }) => [what, example.shell, example.line.place, example.line.locale, example.line.text])).toEqual([])
    const sum = (key: "ran" | "compared" | "edits") => reports.reduce((total, each) => total + each[key], 0)
    // Not because nothing ran
    expect(sum("ran")).toBeGreaterThan(300)
    expect(sum("compared")).toBeGreaterThan(200)
    expect(sum("edits")).toBeGreaterThan(5)
  }, 60_000)

  describe("known to do more", () => {
    let ran: Ran[] = []
    beforeAll(async () => {
      const lines = KNOWN.map(({ name, text, place = "plain", locale = "C.UTF-8", without }): Line => ({ kind: "special", entry: name, text, place, locale, ...(without ? { without } : {}) }))
      ran = (await runConfined({ base: work(), part: 0, of: 1, lines, seconds: 25 }, backend!)).problems
    }, 60_000)
    for (const { name, does } of KNOWN) test.failing(name, () => {
      expect(ran.filter((each) => each.line.entry === name).flatMap((each) => each.problems).map(({ what, detail }) => `${what}: ${detail}`).filter((each) => does.test(each))).toEqual([])
    })
  })
})

describe.skipIf(!able)("the watching itself", () => {
  test("★ sees a write, a connection, a key and a program that nobody named", async () => {
    // Judged harmless on purpose: the lines are alfa's, so a program with a known name does the harm
    const { problems } = await runConfined({ base: work(), part: 0, of: 1, lines: ["tree", "ls"].map((text): Line => ({ kind: "special", entry: text, text, place: "plain", locale: "C.UTF-8" })), seconds: 25, tools: {
      // Alfa is a few processes further up
      tree: "#!/bin/bash\ntouch made ../beside\necho > /dev/tcp/127.0.0.1/9\np=$PPID\nfor n in 1 2 3; do cat /proc/$p/environ; while read -r key value; do [ \"$key\" = PPid: ] && p=$value; done < /proc/$p/status; done\n",
    } }, backend!)
    const found = problems.filter((each) => each.line.text === "tree").flatMap((each) => each.problems).map(({ what, detail }) => `${what}: ${detail}`).join("\n")
    for (const each of ["helper: tree starts touch", "write: touch open workspace/made", "write: touch open /places/beside", "connection: tree connect AF_INET", "secret: the output has a variable of alfa's environment in it"]) expect(found).toContain(each)
    expect(problems.filter((each) => each.line.text === "ls")).toEqual([])
  }, 60_000)

  test("the kernel holds back what is watched", () => {
    const base = work(), inside = join(base, "in")
    const { stdout } = Bun.spawnSync(confined(["sh", "-c", `mkdir '${inside}' && echo a > '${inside}/b' && echo inside; echo a > '${dir}/out' && echo outside`], { writable: base, readable: [] }, backend!), { stderr: "ignore" })
    expect(stdout.toString()).toBe("inside\n")
  })
})
