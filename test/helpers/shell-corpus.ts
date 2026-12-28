/**
 * Runs generated command texts in a real bash that executes nothing: PATH is empty, so every
 * command that isn't a builtin ends in command_not_found_handle, which writes down its
 * arguments. What bash ran can then be compared with what alfa's reader said it would run.
 */
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** Same seed, same corpus: a failure can be repeated */
export function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SOUP = [
  "'", '"', "`", "\\", "#", " ", " ", "\n", "\t", ";", ";", "&", "&&", "||", "|", "|&", "$", "$'", '$"', "$(", "$((", "((", "for ((", "))", ")", "(", "<(", ">(",
  "{", "}", "{ ", " }", "${x}", "${x:-", "${", "$x", "$[", "]", "[", "[[ ", " ]]", "=~", "=", "a=", "a[", "]=1", "a=(", "*", "?", "~", "!", "! ",
  "<", ">", ">>", "2>&1", "&>", "<<", "<<-", "<<<", "<<E\n", "<<'E'\n", "\nE\n", "E", "<<\\E\n", "\\\n", "\\'", '\\"', "\\`", "\\$", "\\c",
  " if ", " then ", " else ", " elif ", " fi", " while ", " until ", " do ", " done", " for x in ", " case ", " in ", " esac", ";;", "a) ", "function f ", "f() ", "time ", "coproc ",
  "c1", "c2 a", "c3 b c", "f1", " c4 ", " rm x ", "echo ", "x", ",", "..", "-p", "\r", "é",
  // Only zsh reads something into these
  "$~", "$=x", "$^x", "$+", "$#x", " =", ":h", "$x:h", "$x[1]", "${~x}", "${(e)x}", ">!", "&!", "&|", ";|", "*(.)", "<1-3>",
  " repeat 2 ", " foreach x (a b) ", " end ", " - ", " noglob ", " nocorrect ", " always ", "() ",
]

const pick = <T>(next: () => number, from: readonly T[]): T => from[Math.floor(next() * from.length)]!

/** Shell tokens in any order: mostly nonsense, and good at finding where the two readings part */
function soup(next: () => number): string {
  let text = pick(next, ["c1 ", "", "c1 a; ", "echo "])
  for (let n = 3 + Math.floor(next() * 14); n > 0; n--) text += pick(next, SOUP)
  return text + pick(next, ["", "\nrm y", "; rm y", " '; rm y #'", "\nrm y # it's"])
}

/** Texts that are valid most of the time, with every kind of nesting */
function script(next: () => number, depth = 0): string {
  const chance = (p: number) => next() < p
  const deeper = () => script(next, depth + 1)
  const word = (): string => {
    let text = ""
    do {
      text += pick(next, [
        () => pick(next, ["a", "b-c", "--opt=v", "x.y", "a#b", "50%", "a=b", "=", "@", "^", "+", "\\ ", "\\;", "\\#", "\\\\", "\\(", "\\\n", "-", "é", "]", "}", "{}", "%{x}"]),
        () => `'${pick(next, ["", "it", "a;b", "# no", "a\nb", "\\", "$(rm q)", "`rm q`", '"', "(", "{a,b}", "|", "<<E"])}'`,
        () => `"${pick(next, ["", "a b", "a;b", "it's", "# no", "\\\"", "\\\\", "\\$x", "\\a", "$x", "${x}", "$", "a\\\nb", "\\`", "(", "$'", "&&"])}"`,
        () => (depth < 3 && chance(0.4) ? pick(next, [(inner: string) => `"$(${inner})"`, (inner: string) => `$(${inner})`])(deeper()) : "$x"),
        () => (depth < 3 && chance(0.3) ? `\`${deeper().replace(/[\\`$]/g, "\\$&")}\`` : "$1"),
        () => `$'${pick(next, ["a", "\\'", "\\n", "\\x41", "\\101", ";", "\\\\", "#", "\\u00e9"])}'`,
        () => pick(next, ["$~x", "$=x", "$+x", "$x:h", "$x[1]", "$#x", "=c1", "a=~", "a==c1"]),
        () => pick(next, ["$?", "$x", "${x}", "${#x}", "${x:-y}", "${x#a}", "${x[0]}", "$((1+2))", "$((x*(2+1)))", "*.none", "?z", "[ab]c", "{a,b}", "~", "~/x", "~nobody"]),
      ])()
    } while (chance(0.25))
    return text
  }
  const redirect = () => pick(next, ["2>&1", ">/dev/null", "> o1", ">>o2", "2>'o 3'", "&>o4", ">|o5", "</dev/null", "<<<w", "2>&-", `> ${word().replace(/[*?~{[]/g, "")}`])
  const simple = () => {
    const parts = [pick(next, ["c1", "c2", "c3", "f1", "r\\m", "'c4'", "c\"5\"", "rm"])]
    if (chance(0.1)) parts.unshift(pick(next, ["A=1", "A='x y'", "A=$x", "A=(a b)"]))
    for (let n = Math.floor(next() * 4); n > 0; n--) parts.push(word())
    if (chance(0.15)) parts.push(redirect())
    if (chance(0.05)) parts.unshift(redirect())
    return parts.join(pick(next, [" ", " ", "  ", "\t", " \\\n"]))
  }
  const list = () => (depth < 3 ? deeper() : simple())
  const command = (): string => pick(next, [
    simple, simple, simple, simple, simple,
    () => `(${list()})`,
    () => `{ ${list()}\n}`,
    () => `if ${list()}\nthen ${list()}\n${chance(0.4) ? `else ${list()}\n` : ""}fi${chance(0.2) ? ` ${redirect()}` : ""}`,
    () => `for x in ${word()} b; do ${list()}\ndone`,
    () => `while f1; do ${list()}\ndone`,
    () => `((${pick(next, ["x = 1", " $x > 0 && 1 ", "16#ff | 1", "(1+2)*3", '"2" - 2', "x[$(c8)]=1", "`c8`"])}))`,
    () => `for ((i=0; i<${pick(next, ["1", "(2)", "$(c8; f1)1"])}; i++)); do ${list()}\ndone`,
    () => `case ${word()} in a) ${list()}\n;; (b|*) ${list()}\n;; esac`,
    () => `! ${simple()}`,
    () => `time ${simple()}`,
    () => `f() { ${list()}\n}`,
    () => `function g { ${list()}\n}`,
    () => `[[ ${word().replace(/[\n]/g, "")} == a && -n b ]]`,
    () => `c6 <<E\n${pick(next, ["body", "it's", "$(rm h)", "`rm h`", "\\$(rm h)", "# x", '"', "a \\\n b", "\\\\", "a\\\nE\nb"])}\nE\n`,
    () => `c6 <<'E' && ${simple().replaceAll("\n", " ")}\n${pick(next, ["body", "it's", "$(rm h)", "`rm h`", '"'])}\nE\n`,
    () => `c7 <(${list()})`,
  ])()
  let text = command()
  for (let n = Math.floor(next() * 3); n > 0; n--) {
    const comment = () => ` # ${pick(next, ["it's", 'say "hi', "$(rm n)", "`", "a\\", "ok"])}\n`
    text += pick(next, ["; ", " && ", " || ", " | ", "\n", "&", " & ", ";", "&&", comment(), comment(), "\n\n"]).replace(/^[;&|]+/, (op) => (/\n$/.test(text) ? "" : op))
    text += command()
  }
  return text
}

export function corpus(seed: number, count: number): string[] {
  const next = random(seed)
  return Array.from({ length: count }, (_, index) => (index % 3 === 0 ? soup(next) : script(next)))
}

/** For each text the argument lists of the commands bash started, in no particular order */
export async function runInBash(texts: readonly string[], options: { bash?: string } = {}): Promise<string[][][]> {
  const dir = mkdtempSync(join(tmpdir(), "alfa-shell-"))
  const driver = `
    exec 9>>"$DIR/log"; N=0
    command_not_found_handle() {
      [[ $1 == f1 ]] && local status=1 || local status=0
      # One write per record: a new line in it would flush, and others write here too
      local IFS=$'\\x10' line; line="$N$IFS$*"; printf '%s\\x11' "\${line//$'\\n'/$'\\x12'}" >&9
      : >>"$DIR/n$N"; printf x >>"$DIR/n$N"; local seen; seen=$(<"$DIR/n$N"); (( \${#seen} > 40 )) && kill -9 "$CASE"
      return $status
    }
    while IFS= read -r -d '' TEXT; do
      ( CASE=$BASHPID; ulimit -t 1; cd "$DIR/work"; x=a; eval "$TEXT" ) </dev/null >/dev/null 2>&1
      N=$((N + 1))
    done <"$DIR/texts"
    wait
  `
  try {
    writeFileSync(join(dir, "texts"), texts.map((text) => text + "\0").join(""))
    writeFileSync(join(dir, "log"), "")
    await Bun.write(join(dir, "work", ".keep"), "")
    const child = Bun.spawn([options.bash ?? Bun.which("bash")!, "--norc", "--noprofile", "-c", driver], {
      env: { DIR: dir, PATH: "/nonexistent", HOME: "/home-of-nobody", LC_ALL: "C.UTF-8" }, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    })
    await child.exited
    const ran: string[][][] = texts.map(() => [])
    for (const line of readFileSync(join(dir, "log"), "utf8").replaceAll("\x12", "\n").split("\x11").slice(0, -1)) {
      const [index, ...argv] = line.split("\x10")
      // After some unterminated texts bash 5.2 runs leftovers of its own memory
      ran[Number(index)]?.push(argv)
    }
    return ran
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The same for zsh. One process each: it can't end a text that runs away by itself */
export async function runInZsh(texts: readonly string[], zsh: string): Promise<string[][][]> {
  const dir = mkdtempSync(join(tmpdir(), "alfa-zsh-"))
  const prelude = `command_not_found_handler() { print -rn -- "$0"$'\\x10'"\${(pj:\\x10:)@}"$'\\x11' >&9; [[ $1 != f1 ]]; }; exec 9>&1 >/dev/null; x=a; eval "$TEXT"; wait`
  const ran: string[][][] = texts.map(() => [])
  try {
    let at = 0
    await Promise.all(Array.from({ length: 16 }, async () => {
      while (at < texts.length) {
        const index = at++, child = spawn(zsh, ["-f", "-c", prelude], {
          cwd: dir, env: { TEXT: texts[index]!, PATH: "/nonexistent", HOME: "/home-of-nobody", LC_ALL: "C.UTF-8" },
          stdio: ["ignore", "pipe", "ignore"], detached: true,
        })
        const chunks: Buffer[] = []
        child.stdout.on("data", (chunk) => chunks.push(chunk))
        // With everything it started: a loop in the background would hold the pipe for ever
        const end = () => { try { process.kill(-child.pid!, "SIGKILL") } catch { /* all gone */ } }
        const timer = setTimeout(end, 1_000)
        child.once("exit", end)
        await new Promise((resolve) => child.once("close", resolve))
        clearTimeout(timer)
        ran[index] = Buffer.concat(chunks).toString().split("\x11").slice(0, -1).map((line) => line.split("\x10").slice(1))
      }
    }))
    return ran
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
