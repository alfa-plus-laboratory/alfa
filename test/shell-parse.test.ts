/**
 * The reader of shell commands against a real bash and a real zsh: whatever they run, the
 * reader must have found, or it must have said that it can't read the text. The commands are
 * generated and none is executed (see helpers/shell-corpus.ts).
 */
import { describe, expect, test } from "bun:test"
import { parseShell, type ShellCommand } from "../src/tool/bash/parse.ts"
import { INDIRECT_EXEC, isShell, scan } from "../src/tool/bash/scan.ts"
import { corpus, runInBash, runInZsh } from "./helpers/shell-corpus.ts"

/** Could these words have become these arguments? A word that isn't literal can be none or many */
function explains(command: ShellCommand, argv: string[]): boolean {
  const from = (word: number, arg: number): boolean => {
    const each = command.words[word]
    if (!each) return arg === argv.length
    if (each.literal && !each.glob && !each.tilde) return argv[arg] === each.text && from(word + 1, arg + 1)
    for (let end = arg; end <= argv.length; end++) if (from(word + 1, end)) return true
    return false
  }
  return from(0, 0)
}

/**
 * zsh runs `repeat 2 rm x` and `- rm x` itself, and shows a file for a redirect without a
 * command. After a name that came out empty, the next word is the command. The words are all
 * there, and none of it passes without a question.
 */
function explainsInZsh(command: ShellCommand, argv: string[]): boolean {
  const name = command.words[0]?.text
  if (name === undefined) return argv.length === 1 && ["cat", "more"].includes(argv[0]!)
  if (explains(command, argv) || (argv[0] === "time" && explains(command, argv.slice(1)))) return true
  if (name !== "time" && !INDIRECT_EXEC.has(name) && command.words[0]!.literal) return false
  // `repeat 2 > file` is a redirect without a command, too
  if (argv.length === 1 && ["cat", "more"].includes(argv[0]!)) return true
  const plain = [argv[0]!.replace(/^-(?=.)/, ""), ...argv.slice(1)]
  return command.words.some((_, at) => at > 0 && explains({ ...command, words: command.words.slice(at) }, plain))
}

/** What the shell ran and the reader didn't mention */
async function missed(texts: string[], shell: "bash" | "zsh" = "bash") {
  const ran = shell === "bash" ? await runInBash(texts) : await runInZsh(texts, zsh!), explained = shell === "bash" ? explains : explainsInZsh
  let commands = 0, read = 0
  const misses = texts.flatMap((text, index) => {
    const parsed = parseShell(text)
    if (!parsed.complete) return []
    read++
    commands += ran[index]!.length
    return ran[index]!.filter((argv) => !parsed.commands.some((each) => explained(each, argv))).map((argv) => ({ text, argv }))
  })
  return { misses, commands, read }
}

/** No bash 5: macOS ships 3.2, which reads some of this differently and has no $BASHPID */
const modern = (() => {
  const bash = process.platform === "win32" ? undefined : Bun.which("bash")
  if (!bash) return false
  return Number(Bun.spawnSync([bash, "-c", "echo $BASH_VERSINFO"]).stdout.toString()) >= 5
})()

/** Every Mac has it. ALFA_TEST_ZSH points at one that isn't installed */
const zsh = process.platform === "win32" ? undefined : process.env["ALFA_TEST_ZSH"] ?? Bun.which("zsh") ?? undefined

describe.skipIf(!zsh)("every command that zsh runs is found", () => {
  test("in generated texts", async () => {
    const { misses, read, commands } = await missed([1, 2, 3].flatMap((seed) => corpus(seed * 1_000, 400)), "zsh")
    expect(misses.slice(0, 5)).toEqual([])
    expect(read).toBeGreaterThan(400)
    expect(commands).toBeGreaterThan(800)
  }, 60_000)

  test("in what only zsh reads that way", async () => {
    const texts = [
      "c1 $~HOME/a", "c1 $=HOME", "c1 \"$HOME:h/a\"", "c1 $HOME[1]", "c1 $+HOME", "c1 =zsh", "c1 \"\"~/a", "c1 $\"a\"", "c1 $é.env", "c1 \"$HOMEé\"", "c1 a &!rm y", "é=1 rm y", "{rm y}", "c1 a}", "repeat 1 rm y", "- rm y", "noglob rm y",
      "c1 <1-3>", "if true { rm y }", "if [[ a ]] rm y", "for x (a b) rm y", "foreach x (a b); rm y; end", "{ c1 } always { rm y }", "c1 *(.)", "c1 =(rm y)", "c1 >! o1; rm y", "c1 a &| rm y", "() { rm y }",
    ]
    expect((await missed(texts, "zsh")).misses).toEqual([])
  }, 20_000)
})

describe.skipIf(!modern)("every command that bash runs is found", () => {
  test("in generated texts", async () => {
    const seeds = [1, 2, 3, 4]
    const results = await Promise.all(seeds.map((seed) => missed(corpus(seed * 1_000, 250))))
    expect(results.flatMap((each) => each.misses).slice(0, 5)).toEqual([])
    // The corpus still says something: most of it is read, and it runs commands
    expect(results.reduce((sum, each) => sum + each.read, 0)).toBeGreaterThan(400)
    expect(results.reduce((sum, each) => sum + each.commands, 0)).toBeGreaterThan(800)
  }, 60_000)

  // Each of these once hid a command, from the first reader or from an early state of this one
  test("in the forms that hid one", async () => {
    const texts = [
      "c1 -la # list what's here\nrm y # it's stale", "c1 # '\nrm y #'", "c1 $'\\'' ; rm y # '", "c1 () ( rm y ); c1", "c1() { rm y; }; c1",
      "(rm y)", "{ rm y; }", "if c1; then rm y; fi", "for x in a; do rm y; done", "case a in a) rm y;; esac", "while f1 || rm y; do c1; done", "! rm y", "time rm y", "c1 | time rm y",
      "c1 \"$(rm y)\"", "c1 `rm y`", "c1 \"`rm y`\"", "x=$(rm y)", "c1 ${x:-$(rm y)}", "c1 <(rm y)", "c1 <<E\n$(rm y)\nE", "c1 <<'E'\nit's\nE\nrm y", "c1 <<-E\n\tit's\n\tE\nrm y",
      "c1 a\\\n; rm y", "c1 && \\\nrm y", "c1 \\# '\nrm y #'", "c1 a#'\n#'; rm y", "c1 &>o; rm y", "c1 2>&1; rm y", "c1 &rm y", "a[ # ]=1\nrm y", "[[ a == (x #y) ]]\nrm y", "c1 ${x#\"'\"}; rm y #'",
      "c1 |& rm y", "c1 \"a\\\"; rm q\"; rm y", "c1 a=~ ; rm y", "$(c1)\nrm y", "c1 $((1 # 2))\nrm y",
    ]
    const { misses } = await missed(texts)
    expect(misses).toEqual([])
    const unread = texts.filter((text) => !parseShell(text).complete)
    // Reading none of them would pass too
    expect(unread.length).toBeLessThan(6)
  }, 20_000)
})

test("the text and the pieces of what is read are the words bash would pass", () => {
  const words = (text: string) => parseShell(text).commands.map((each) => each.words.map((word) => word.text))
  expect(words(`echo 'a b' "c d" e\\ f $'g\\x41'`)).toEqual([["echo", "a b", "c d", "e f", "gA"]])
  expect(words("A=1 npm test > out 2>&1")).toEqual([["npm", "test"]])
  expect(parseShell("A=1 npm test > out 2>&1").commands[0]).toMatchObject({ raw: "A=1 npm test > out 2>&1", redirects: [{ op: ">", target: { text: "out" } }, { op: ">&" }] })
})

// For a deny of the user everything behind such a place was hidden, and the rest of the line ran
test("★ what can't be read ends with the next sign between commands, and the ones behind it are found", () => {
  const found = (text: string) => { const { complete, commands } = parseShell(text); return [text, complete, commands.at(-1)?.raw] }
  for (const text of [
    'echo "${X:-"none"}"; c1 a', "echo ${f//\\//-} && c1 a", "echo $[1+2] | c1 a", "ls !(x)\nc1 a", "if [ $[1] ]; then c1 a; fi", "for x in ${y:-'z'}; do c1 a; done", "case $x in a) echo $[1];; b) c1 a;; esac", "x=$(echo ${a//\\//-} | tr a b); c1 a",
    'cat <<E\n${X:-"y"}\nE\nc1 a', "cat <<E $[1]\nrm x\nE\nc1 a", "((ls); (c1 a))", "coproc ls; c1 a",
  ]) expect(found(text)).toEqual([text, false, "c1 a"])
  // And these are read
  for (const text of ["((i++)); c1 a", "for ((i=0; i<3; i++)); do c1 a; done", "for ((;;)) do c1 a; done", "while (( n < 3 && $x )); do c1 a; done", "if (( \"$n\" > 0 )); then c1 a; fi", "echo $((16#ff)); c1 a", "cat <<E\na && \\\n b\nE\nc1 a"]) expect(found(text)).toEqual([text, true, "c1 a"])
  expect(parseShell("(( $(rm y) > 0 ))").commands.map((each) => each.raw)).toEqual(["rm y", "(( $(rm y) > 0 ))"])
})

test("a shell is one under each of its names, and with its version", () => {
  for (const name of ["sh", "bash", "rbash", "bash5", "bash-5.2", "zsh", "zsh-5.9", "dash", "ash", "ksh93", "mksh", "fish", "tcsh", "pwsh"]) expect([name, isShell(name)]).toEqual([name, true])
  for (const name of ["shfmt", "ssh", "bashate", "fisher", "hash", "sha256sum", "crash"]) expect([name, isShell(name)]).toEqual([name, false])
})

test("what can't be read is said to be so, never guessed", () => {
  for (const text of ["echo 'open", 'echo "open', "echo `open", "echo $(open", "( ls", "if true; then ls", "ls )", "coproc ls", "cat <<E", "if true { rm y }\nthen ls; fi", "echo a >! y"]) {
    expect([text, parseShell(text).complete]).toEqual([text, false])
    expect(scan(text)).toMatchObject({ parseOk: false, forceAsk: true })
  }
})

test("a long command is read in one pass", () => {
  const started = performance.now()
  expect(parseShell(`cat > notes.md <<'E'\n${"it's a line with \"quotes\" and $(nothing)\n".repeat(10_000)}E\nls`).commands.at(-1)?.raw).toBe("ls")
  expect(parseShell("echo a; ".repeat(20_000)).commands).toHaveLength(20_000)
  parseShell("$(".repeat(5_000))
  parseShell("(".repeat(50_000))
  for (const each of ["(;", "$[1];", "${a\\};", "'a;", "((;", "<<E $[1]\n"]) parseShell(each.repeat(20_000))
  expect(performance.now() - started).toBeLessThan(3_000)
})
