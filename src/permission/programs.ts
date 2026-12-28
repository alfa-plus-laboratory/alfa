/**
 * Which program a word names, and which programs start another one. Shared by the user's rules
 * (inside.ts), by what an "always" stores (arity.ts) and by the levels auto sets itself
 * (auto/floors.ts): while each had its own reading, `npx vercel@latest` was a `vercel` to one
 * of them and passed the rule against it.
 *
 * ⚠ Only where taking one program for another asks or refuses too often at worst. What may run
 *   without a review goes by the name as written, see quiet.ts.
 */
import { baseName, INDIRECT_EXEC } from "../tool/bash/scan.ts"

/** `gtimeout`, `grm`: the GNU programs next to those of macOS, as Homebrew calls them */
const GNU = /^g(?=(?:awk|cat|chgrp|chmod|chown|cp|cut|date|dd|env|find|e?grep|fgrep|head|install|ln|ls|mkdir|mktemp|mv|nice|nohup|rm|rmdir|sed|shred|sort|split|stat|stdbuf|tail|tar|tee|timeout|touch|truncate|unlink|xargs)$)/
/** Packages whose program has another name */
const PACKAGES: Record<string, string> = { "@changesets/cli": "changeset", "@biomejs/biome": "biome", "@angular/cli": "ng", "@nestjs/cli": "nest", "@railway/cli": "railway", "@sentry/cli": "sentry-cli", "@vscode/vsce": "vsce", "firebase-tools": "firebase", typescript: "tsc" }

/**
 * Without its folder and without a version: `npm@latest`, `ruff==0.4`, `/usr/bin/python3.12`.
 * ⚠ `python3.12` is a `python3`, and not the `python` that somebody may have denied in favour of it
 */
export function programName(text: string): string {
  const name = /^@[\w.-]+\/[\w.-]+/.exec(text)?.[0] ?? baseName(text).replace(/(?<=.)(?:@|[=~<>!]=|\[).*$/, "").replace(/(?<=[a-z]\d*)(?:\.\d+)+$/, "").replace(/\.(?:exe|cmd|bat)$/i, "")
  return Object.hasOwn(PACKAGES, name) ? PACKAGES[name]! : name.replace(GNU, "")
}

/** They run what stands behind their own options, and do nothing else with it */
export const PASSES_ON: ReadonlySet<string> = new Set([...INDIRECT_EXEC, ...(
  "time busybox toybox taskset chrt strace ltrace script systemd-run runuser setpriv caffeinate alias npx pnpx bunx uvx " +
  "arch xcrun corepack unbuffer chronic fakeroot numactl prlimit cpulimit winpty rlwrap proxychains proxychains4 torsocks torify softlimit chpst setlock envdir daemonize sem"
).split(" ")])

/** The word behind which another program stands. ★ Anywhere in the line, because options come in front of it: `npm -w web exec -- rm x`, `yarn workspace a exec rm x` */
export const RUNS: Record<string, RegExp> = {
  npm: /^(?:exec|x)$/, pnpm: /^(?:exec|x|dlx)$/, yarn: /^(?:exec|dlx)$/, bun: /^(?:exec|x)$/, bundle: /^exec$/, lerna: /^exec$/, nx: /^exec$/, asdf: /^exec$/, direnv: /^exec$/, mise: /^(?:exec|x)$/, rustup: /^run$/,
  ...Object.fromEntries(["uv", "poetry", "pipenv", "pdm", "hatch", "rye", "pipx", "pixi", "conda", "mamba", "micromamba"].map((name) => [name, /^run$/])),
}

/** What these do themselves. ★ Any other word is a program of the project's packages, besides its scripts: `pnpm vercel --prod` */
const OWN: Record<string, ReadonlySet<string>> = Object.fromEntries(Object.entries({
  pnpm: "add i install install-test it ci update up upgrade remove rm uninstall un link ln unlink import rebuild rb prune fetch patch patch-commit patch-remove dedupe audit list ls ll la outdated why licenses exec x dlx create run run-script test t tst start restart stop publish pack root bin store server env setup config set get c doctor init deploy self-update approve-builds ignored-builds cat-file cat-index find-hash recursive multi m help version login logout adduser whoami search view info show ping owner access dist-tag deprecate unpublish token team pkg bugs docs repo star unstar profile completion",
  yarn: "access add audit autoclean bin cache check config constraints create dedupe dlx exec explain foreach generate-lock-entry global help import info init install licenses link list login logout node outdated owner pack patch patch-commit plugin policies publish rebuild remove run search set stage tag team unlink unplug up upgrade upgrade-interactive version versions why workspace workspaces",
  bun: "run test x exec repl install i a add ci remove rm update up outdated link unlink publish patch patch-commit pm build init create c upgrade audit info why feedback help completions",
}).map(([name, words]) => [name, new Set(words.split(" "))]))

/** Places in a line of pnpm, yarn or bun where a program may stand without `exec` in front of it */
export function ofPackages(name: string, texts: readonly string[]): number[] {
  const own = Object.hasOwn(OWN, name) ? OWN[name] : undefined
  if (!own) return []
  const places = new Set([1]), found: number[] = []
  for (const at of places) {
    const text = texts[at]
    if (text === undefined || text === "--") continue
    // Which options take a value isn't known: `--filter web`, `-r`
    if (text.startsWith("-")) { places.add(at + 1).add(at + 2); continue }
    if (!own.has(text)) found.push(at)
    else if (text === "workspace") places.add(at + 2)
    else if (/^(?:workspaces|foreach|recursive|multi|m)$/.test(text) || (text === "run" && name !== "pnpm")) places.add(at + 1)
  }
  return found
}

/** From each of these places on, also behind options, with the word next to them and without it */
export function pastOptions(from: Iterable<number>, texts: readonly string[]): Set<number> {
  const places = new Set(from)
  for (const at of places) if (texts[at]?.startsWith("-")) { places.add(at + 1); if (at + 1 < texts.length) places.add(at + 2) }
  return places
}

/** Tests and checks: every word behind them says what to look at, `-c` included */
export const CHECKS = "pytest jest vitest mocha ava eslint prettier stylelint oxlint tsc vue-tsc black isort mypy pyright flake8 pylint rubocop rspec phpunit phpstan ruff rustfmt gofmt shellcheck shfmt yamllint clang-format clang-tidy ctest".split(" ")
