/**
 * An ordinary day of commands, and which of them stop to ask. A question that nobody expects
 * trains the user to press Enter, so the lists here matter as much as what must be stopped:
 * what plainly only looks runs everywhere, what does something asks once, and the same work in
 * another ecosystem or behind `CI=1` is asked about in the same way.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { PermissionGate, type PromptRequest } from "../src/permission/gate.ts"
import type { PermissionMode } from "../src/permission/mode.ts"
import type { PermissionRules } from "../src/permission/user-rules.ts"
import { scan } from "../src/tool/bash/scan.ts"
import type { AskDecision, AskInput } from "../src/tool/types.ts"

const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-dev-"))), ROOT = join(dir, "project")
for (const path of [".env", ".husky/pre-commit", "package.json", "src/a.ts", "src/b.ts", "script.sh", "script.py", ".venv/bin/activate", ".venv/bin/pytest", "gradlew", "frontend/package.json", "../other/Makefile"]) {
  mkdirSync(dirname(join(ROOT, path)), { recursive: true })
  writeFileSync(join(ROOT, path), "")
}
Bun.spawnSync(["git", "init", "-q"], { cwd: ROOT })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** The way the bash tool asks */
const bash = (command: string): AskInput => {
  const read = scan(command)
  return { permission: "bash", patterns: read.parseOk ? read.segments.map((each) => each.raw) : [command], metadata: { command, workdir: ROOT, shellPosix: true, reasons: read.reasons } }
}
const gateIn = (mode: PermissionMode, answer: AskDecision = "reject") => {
  const asked: PromptRequest[] = [], stored: string[] = []
  const gate = new PermissionGate(async (request) => { asked.push(request); return answer }, { root: ROOT, outsideReads: { open: (path) => path.startsWith(ROOT), ask: async () => {} }, remember: (rules) => stored.push(...rules.map((rule) => rule.pattern)) })
  gate.setMode(mode)
  return { gate, asked, stored, runs: (command: string) => gate.ask(bash(command)).then(() => true, () => false) }
}

const LOOKS = [
  "ls -la", "cat src/a.ts | head -50", "sed -n '1,120p' src/a.ts", "grep -rn TODO src", "rg foo", "rg -n --type ts export .", "find . -name '*.ts' -not -path './node_modules/*'",
  "tree -L 2", "which python3", "command -v node", "type node", "python3 --version", "git --version", "node -v", "echo $?", "echo \"$HOME\"", "df -h", "ps aux | grep node", "sort src/a.ts | uniq -c | sort -rn", "[ -f package.json ] && echo yes || echo no",
  "nl -ba src/a.ts | sed -n '10,20p'", "diff src/a.ts src/b.ts", "wc -l src/*.ts", "cd src && ls -la", "jq -r '.scripts | keys[]' package.json", "grep -rn foo . --include='*.ts' --exclude-dir=node_modules",
  "git status", "git diff --stat main...HEAD", "git --no-pager log --oneline -5", "git show HEAD", "git show HEAD~1:src/a.ts", "git blame src/a.ts", "git branch -a", "git rev-parse --short HEAD", "git ls-files | head", "cd src && git diff",
]

/**
 * They change nothing either, and ask all the same: each of them is a small language, starts
 * another program or asks a server, and what looked harmless in one of these forms was not.
 * The value is what an always stores; without one there is none to offer.
 */
const LOOKS_TOO: Record<string, string | undefined> = {
  "find . -name '*.ts' | xargs wc -l": "find . -name '*.ts' | xargs wc -l", "find src -name '*.ts' -exec grep -l foo {} +": undefined, "for f in src/*.ts; do wc -l \"$f\"; done": undefined, "if [ -f package.json ]; then echo yes; fi": undefined, "wc -l $(git ls-files)": undefined, "ls # what is here": "ls",
  "awk '{print $1}' src/a.ts": "awk '{print $1}' src/a.ts", "less src/a.ts": "less src/a.ts", "bash -n script.sh": "bash -n script.sh", "echo $PATH": "echo $PATH", "lsof -i :3000": "lsof -i :3000",
  "git grep foo": "git grep foo", "git stash list": "git stash list", "npm ls react": "npm ls react", "npm --version": "npm --version", "docker ps": "docker ps", "git diff HEAD:src": "git diff HEAD:src",
}

/** The command → the rule an "always" stores for it */
const ONCE: Record<string, string> = {
  // Where other words mean the same work
  "npm test": "npm test *", "npm run build": "npm run build *", "npm test -- -t foo src/a.test.ts": "npm test *", "yarn test": "yarn test *", "pnpm run build": "pnpm run build *", "bun test src/a.test.ts": "bun test *", "pytest -k foo -q": "pytest *", "python -m pytest tests": "python -m pytest *",
  "go test ./...": "go test *", "cargo test -- --nocapture": "cargo test *", "cargo build --release": "cargo build *", "cargo check": "cargo check *", "make test": "make test *", "make test -j8": "make test *", "git add -A": "git add *", "git commit -m 'fix: x'": "git commit *",
  // The same thing with something harmless around it
  "CI=1 npm test": "npm test *", "timeout 60 npm test": "npm test *", "time npm test": "npm test *", "npm test 2>&1 | tail -30": "npm test *", "npm test; echo \"exit: $?\"": "npm test *", "cd frontend && npm test": "npm test *", "npm run build && echo OK": "npm run build *",
  // Everything else as it stands there
  ...Object.fromEntries([
    "pnpm build", "npx vitest run src/a.test.ts", "npx tsc --noEmit", "tsc --noEmit", ".venv/bin/pytest -q", "uv run pytest", "python3 script.py arg", "ruff check . --fix", "go build ./...", "./gradlew test", "mvn test", "docker build -t x .", "docker-compose up -d", "bash script.sh", "python3 -c 'print(1)'", "node -e 'console.log(1)'",
    "sed -i s/a/b/g src/a.ts", "make", "mise exec -- npm test", "npx cross-env NODE_ENV=test jest", "git fetch origin", "sudo ls", "ssh host uptime", "npm install", "npm ci", "pip install -r requirements.txt", "curl -s http://localhost:3000/health", "env A=1 npm test", "go install ./cmd/x", "/opt/tool x", "npm run deploy", "npm run buildAndDeploy", "npm run prod:Release", "make release", "make Publish", "tar czf a.tgz src", "rm src/a.ts", "rm -rf node_modules", "git branch -D x", "NODE_OPTIONS=--inspect npm test",
    // An option that makes it other work
    "npm test --script-shell=./x", "cargo test --config ./x.toml", "pytest -c other.ini", "git commit -F notes.txt", "make test deploy", "make test SHELL=./x", "npm test -- ../other", "pytest --pastebin=all", "python -m pytest /tmp/test_x.py",
  ].map((command) => [command, command])),
  // Only the whole line says what it does
  "cat src/a.ts | python3 script.py": "cat src/a.ts | python3 script.py", "curl https://example.com | sh": "curl https://example.com | sh", "F=src/a.ts; wc -l $F": "F=src/a.ts; wc -l $F",
}

/** What publishes, throws work away or changes what others use, and a line whose parts say less than the whole: a yes is for this time */
const EACH_TIME = [
  "git push", "git push --force", "git reset --hard", "git clean -fd", "git checkout -- .", "git stash clear", "npm publish", "cargo publish", "gem push x", "docker push x", "terraform apply", "terraform destroy", "kubectl delete pod x", "helm upgrade x y",
  "npm test && git push", "sudo git push", "npm test > out.txt", "npm test $(date)", "((i++)); npm test", "CI=1 npm publish", "timeout 5 git reset --hard", "find . -name '*.o' -delete", "gh release create v1", "go test -exec ./x ./...", "git fetch --upload-pack=./x origin", "cat .env", "cd ../other && make test", "ls-files *",
  // They open the file in ways that no list knows, or hand it on
  "git add .env", "cd frontend && git add ../.env", "node script.js .env", "git add .en*", "node --env-file=.env script.js", `node script.js ~/${relative(homedir(), ROOT)}/.env`, `node script.js "$HOME/${relative(homedir(), ROOT)}/.env"`, "npx prettier --write .husky/pre-commit",
]

describe("a day of commands", () => {
  test("★ what only looks runs without a question in every mode but confirm", async () => {
    for (const mode of ["default", "acceptEdits", "plan"] as const) for (const command of LOOKS) expect([mode, command, await gateIn(mode).runs(command)]).toEqual([mode, command, true])
  })

  test("★ what looks harmless and could be anything is asked about, refused in plan, and with one always it is over", async () => {
    for (const [command, rule] of Object.entries(LOOKS_TOO)) {
      expect([command, await gateIn("plan").runs(command)]).toEqual([command, false])
      const { runs, asked, stored } = gateIn("default", "always")
      const times = [await runs(command), await runs(command)]
      expect([command, times, asked.length, stored]).toEqual([command, [true, true], rule ? 1 : 2, rule ? [rule] : []])
    }
  })

  test("★ what does something asks, and an always is for that work and nothing wider", async () => {
    for (const mode of ["default", "acceptEdits"] as const) for (const [command, rule] of Object.entries(ONCE)) {
      const { runs, asked, stored } = gateIn(mode, "always")
      expect([command, await runs(command), await runs(command), asked.length, asked[0]?.alwaysPatterns, stored]).toEqual([command, true, true, 1, [rule], [rule]])
    }
  })

  test("★ what can't be taken back offers no always", async () => {
    for (const command of EACH_TIME) {
      const { runs, asked, stored } = gateIn("default", "always")
      await runs(command)
      await runs(command)
      expect([command, asked.map((request) => request.forbidAlways), stored]).toEqual([command, [true, true], []])
    }
  })

  test("★ making, copying and moving files is an edit: asked about in default, not in acceptEdits, not done in plan", async () => {
    const inModes = (command: string) => Promise.all((["default", "acceptEdits", "plan"] as const).map((mode) => gateIn(mode).runs(command)))
    for (const command of ["mkdir -p src/x", "mkdir -p src/x && touch src/x/a.ts", "cp src/a.ts src/c.ts", "mv src/a.ts src/c.ts", "cp -r src lib && ls lib", "cd src && cp a.ts b.ts"]) expect([command, await inModes(command)]).toEqual([command, [false, true, false]])
    // Where an edit would ask, or where the text doesn't tell what is copied where
    for (const command of ["cp src/a.ts .husky/pre-commit", "mv .env env.txt", "cp .env env.txt", "cp src/a.ts ../x.ts", "cp -r . ../copy", "cp src/*.ts lib", "cp $X lib", "mv src/a.ts \"$HOME/a.ts\"", "touch .env", "mkdir .git/x", "rm src/a.ts", "ln -s src lib"]) expect([command, await inModes(command)]).toEqual([command, [false, false, false]])
  })

  test("★ an always covers no other file and no other kind of work than what was asked about", async () => {
    symlinkSync(".git/hooks", join(ROOT, "hooks"))
    for (const [approved, later] of [
      ["cp src/a.ts src/b.ts", "cp src/a.ts src/c.ts"], ["cp src/a.ts src/b.ts", "cp src/a.ts hooks/pre-commit"], ["docker build -t x .", "docker build --push -t x ."], ["python3 script.py", "python3 script.py --all"], ["rm src/a.ts", "rm src/b.ts"],
      ["npm test", "for PATH in .; do npm test; done"], ["npm test", "PATH=.; npm test"], ["npm test", "npm run test"], ["npm run build", "npm run build:prod"], ["make build", "make build install"], ["make build", "make deploy"], ["git commit -m x", "git \"push\""], ["npm test", "npm \"publish\""], ["npm test", "npm test $X"],
      ["cat src/a.ts | python3 script.py", "cat src/b.ts | python3 script.py"], ["F=src/a.ts; wc -l $F", "wc -l $F"],
    ] as const) {
      const { runs, asked, stored } = gateIn("default", "always")
      await runs(approved)
      expect([approved, stored.length]).toEqual([approved, 1])
      await runs(later)
      expect([later, asked.length]).toEqual([later, 2])
    }
  })

  /** The first is approved for good; which of the others still ask */
  const askedAfter = async (approved: string, later: readonly string[]) => {
    const { runs, asked, stored } = gateIn("default", "always")
    await runs(approved)
    expect([approved, stored.length]).toEqual([approved, 1])
    const found: Array<[string, boolean]> = []
    for (const command of later) { const before = asked.length; await runs(command); found.push([command, asked.length > before]) }
    return found
  }

  test("★ of the commands that may come with other words, no option that runs a program or reaches elsewhere is covered", async () => {
    for (const [approved, later] of Object.entries({
      "npm run build": ["npm run build --script-shell=./x", "npm run build --prefix ../other", "npm run build -- --out ../x"], "npm test": ["npm test --node-options='-r ./x'", "npm test -w other"], "make build": ["make build SHELL=./x", "make build -f x.mk", "make build --eval='x'", "make build \"deploy\""],
      "go test ./...": ["go test -toolexec ./x ./...", "go test -exec=./x ./...", "go test -vettool=./x ./...", "go test -C ../x ./..."], "cargo build": ["cargo build --config 'build.rustc-wrapper=\"./x\"'", "cargo build --manifest-path ../x/Cargo.toml"], "pytest": ["pytest -p x", "pytest -c x.ini", "pytest ../other", "pytest --pastebin=all"], "git commit -m x": ["git commit -F notes.txt", "git commit --template=x", "git commit -m two -- ../other/Makefile", `git commit -m "" ${dir}/other/Makefile`, "git commit -mfoom ../other/Makefile", "git commit -m x :/other"],
      "git add src/a.ts": ["git add ../other/Makefile", `git add ${dir}/other/Makefile`, `git add ${ROOT}/../other`, "git add ~/x", "git add :/", "git add ':(top)other/x.ts'"],
    })) expect([approved, (await askedAfter(approved, later)).filter(([, asked]) => !asked)]).toEqual([approved, []])
  })

  test("★ and it goes on covering the same work with other names and ordinary options", async () => {
    for (const [approved, later] of Object.entries({
      "git add -A": ["git add src/a.ts", "git add -u"], "git commit -m x": ["git commit -am \"fix: delete the 'old' push\"", "git commit --amend --no-edit", "git commit -m 'docs: /etc and ../x'", "git commit -am /etc", "git commit --message=../x src/a.ts"], "npm run build": ["npm run build -- --mode production"], "npm test": ["CI=1 npm test 2>&1 | tail -5", "cd frontend && npm test", `npm test -- ${ROOT}/src/a.test.ts`],
      "go test ./...": ["go test -run TestX -v -count=1 ./pkg", "go test -cover ./..."], "cargo test": ["cargo test -p x -- --nocapture"], "make test": ["make test -j8", "make test -s -k"], "pytest": ["pytest -k delete tests/test_delete.py", "pytest -x -vv --tb=short", "pytest --cov=src", `pytest ${ROOT}/tests/test_a.py -q`],
    })) expect([approved, (await askedAfter(approved, later)).filter(([, asked]) => asked)]).toEqual([approved, []])
  })

  test("★ next to commands that were approved everything that only looks runs, git as well", async () => {
    const { runs, asked } = gateIn("default", "always")
    await runs("npm test")
    await runs("git add -A && git commit -m x")
    for (const [command, more] of [["npm test 2>&1 | tail -5", 0], ["cd frontend && npm test; echo done", 0], ["git status", 0], ["git status && npm test", 0], ["git add -A && git commit -m x && git status && git log --oneline -1", 0], ["npm test && git fetch", 1]] as const) {
      const before = asked.length
      await runs(command)
      expect([command, asked.length - before]).toEqual([command, more])
    }
  })

  test("★ a file outside is a question about the file, and its answer holds; an allow for the command or the file is one", async () => {
    const outside = join(dir, "other/Makefile"), line = `tail -5 ${outside}`
    const tries = async (mode: PermissionMode, rules: PermissionRules, commands: string[], approved: string[] = []) => {
      const files: string[] = [], lines: string[] = [], opened = new Set<string>()
      const gate: PermissionGate = new PermissionGate(async ({ patterns }) => { lines.push(patterns.join(" && ")); return "once" }, {
        root: ROOT, rules: [rules], auto: async () => ({ allow: true }),
        outsideReads: { open: (path) => opened.has(path) || gate.checkFile(path, "read") === "allow", ask: async (path) => { files.push(path); opened.add(path) } },
      })
      gate.restoreApproved(approved.map((pattern) => ({ permission: "bash", pattern, action: "allow" })))
      gate.setMode(mode)
      for (const command of commands) await gate.ask(bash(command))
      return [files, lines]
    }
    for (const mode of ["default", "acceptEdits", "plan", "auto"] as const) {
      expect([mode, await tries(mode, {}, [line, line, `${line} | wc -l`])]).toEqual([mode, [[outside], []]])
      expect([mode, await tries(mode, { allow: [`Read(/${dir}/**)`] }, [line])]).toEqual([mode, [[], []]])
    }
    expect(await tries("default", { allow: ["Bash(tail *)"] }, [line])).toEqual([[], []])
    // The names that a wildcard finds, and not one called `*`
    expect(await tries("default", {}, ["cat ../other/M*"])).toEqual([[outside], []])
    // An allow for its neighbour is none for it, in no mode
    for (const mode of ["default", "acceptEdits", "plan", "auto"] as const) expect([mode, await tries(mode, { allow: ["Bash(git status)"] }, [`git status; ${line}`])]).toEqual([mode, [[outside], []]])
    for (const mode of ["default", "acceptEdits", "auto"] as const) expect([mode, await tries(mode, { allow: ["Bash(npm test *)"] }, [`npm test && ${line}`])]).toEqual([mode, [[outside], []]])
    expect(await tries("default", { allow: ["Bash(npm test *)", "Bash(tail *)"] }, [`npm test && ${line}`])).toEqual([[], []])
    expect(await tries("default", { allow: ["Bash"] }, [`npm test && ${line}`])).toEqual([[], []])
    // The other command has its approval, so the file is all there is to ask about, once
    expect(await tries("default", {}, [`npm test && ${line}`, `npm test && ${line}`], ["npm test *"])).toEqual([[outside], []])
    expect(await tries("default", {}, [`npm test && ${line}`])).toEqual([[], [`npm test && ${line}`]])
  })

  test("★ an always for a line stores what was shown: every rule, and nothing about the harmless parts", async () => {
    const { runs, asked, stored } = gateIn("default", "always")
    await runs("cd frontend && git add -A && git commit -m x | tail -3")
    expect(asked[0]!.alwaysPatterns).toEqual(["git add *", "git commit *"])
    expect(stored).toEqual(asked[0]!.alwaysPatterns)
  })

  test("★ an approval is for this project's folder", async () => {
    const { runs, asked } = gateIn("default", "always")
    await runs("make test")
    await runs("python3 script.py")
    expect(asked).toHaveLength(2)
    for (const command of ["cd ../other && make test", "make -C ../other test", "cd /tmp && python3 script.py", "make test -f /tmp/Makefile", "make test --file=../other/Makefile", "python3 script.py ../other"]) {
      const before = asked.length
      await runs(command)
      expect([command, asked.length - before]).toEqual([command, 1])
    }
  })

  test("a secret in the project doesn't make every search ask", async () => {
    // rg leaves hidden files out, --include the others and git grep untracked ones; the rest shows .env
    for (const command of ["rg foo", "rg -t ts foo", "rg -g '*.ts' foo", "grep -rn --include='*.ts' foo .", "grep -rn foo src"]) expect([command, await gateIn("plan").runs(command)]).toEqual([command, true])
    for (const command of ["rg --hidden foo", "rg -uu foo", "rg -t sh foo", "grep -rn foo .", "grep -rn --exclude='*.lock' --include='*.ts' foo .", "cat .env"]) expect([command, await gateIn("plan").runs(command)]).toEqual([command, false])
    // --exclude is about files. grep goes into a folder of that name, and there a rule may have closed one
    mkdirSync(join(ROOT, "node_modules/p"), { recursive: true }); writeFileSync(join(ROOT, "node_modules/p/x.txt"), "")
    const { gate, runs } = gateIn("plan")
    gate.setHostRules({ deny: ["Read(node_modules/p/x.txt)"] })
    for (const [option, quiet] of [["--exclude", false], ["--exclude-dir", true]] as const) expect([option, await runs(`grep -rn foo . --exclude=.env ${option}=node_modules`)]).toEqual([option, quiet])
    // A rule about a file makes a search that comes across it no longer quiet, and refuses nothing
    const denied = gateIn("bypass")
    denied.gate.setHostRules({ deny: ["Read(.env)"] })
    for (const command of ["rg foo", "git grep foo", "grep -rn foo src", "rg --hidden foo", "grep -rn foo"]) expect([command, await denied.runs(command)]).toEqual([command, true])
    expect(await denied.runs("cat .env")).toBe(false)
  })
})
