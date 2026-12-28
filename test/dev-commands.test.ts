/**
 * An ordinary day of commands, and which of them stop to ask. A question that nobody expects
 * trains the user to press Enter, so the lists here matter as much as what must be stopped:
 * what plainly only looks runs everywhere, what does something asks once, and the same work in
 * another ecosystem or behind `CI=1` is asked about in the same way.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { PermissionGate, type PromptRequest } from "../src/permission/gate.ts"
import type { PermissionMode } from "../src/permission/mode.ts"
import { scan } from "../src/tool/bash/scan.ts"
import type { AskDecision, AskInput } from "../src/tool/types.ts"

const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-dev-"))), ROOT = join(dir, "project")
for (const path of [".env", "package.json", "src/a.ts", "src/b.ts", "script.sh", "script.py", ".venv/bin/activate", ".venv/bin/pytest", "gradlew", "frontend/package.json", "../other/Makefile"]) {
  mkdirSync(dirname(join(ROOT, path)), { recursive: true })
  writeFileSync(join(ROOT, path), "")
}
Bun.spawnSync(["git", "init", "-q"], { cwd: ROOT })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** The way the bash tool asks */
const bash = (command: string): AskInput => {
  const read = scan(command)
  return { permission: "bash", patterns: read.parseOk ? read.segments.map((each) => each.raw) : [command], force: read.forceAsk, forbidAlways: read.forbidAlways, metadata: { command, workdir: ROOT, shellPosix: true, reasons: read.reasons } }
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
 * An always ends the question where there is one kind of command to name.
 */
const LOOKS_TOO: Record<string, string | undefined> = {
  "find . -name '*.ts' | xargs wc -l": undefined, "find src -name '*.ts' -exec grep -l foo {} +": undefined, "for f in src/*.ts; do wc -l \"$f\"; done": undefined, "if [ -f package.json ]; then echo yes; fi": undefined, "wc -l $(git ls-files)": undefined, "ls # what is here": "ls",
  "awk '{print $1}' src/a.ts": "awk '{print $1}' src/a.ts", "less src/a.ts": "less src/a.ts", "bash -n script.sh": undefined, "echo $PATH": "echo $PATH", "lsof -i :3000": "lsof *",
  "git grep foo": "git grep *", "git stash list": "git stash list *", "git reflog": "git reflog *", "npm ls react": "npm ls *", "npm --version": "npm --version", "pip list": "pip list *", "docker ps": "docker ps *",
}

/** The command → the rule an "always" stores for it */
const ONCE: Record<string, string> = {
  "npm test": "npm test *", "npm run build": "npm run build *", "yarn test": "yarn test *", "pnpm build": "pnpm build *", "bun test": "bun test *", "deno test": "deno test *", "npx vitest run src/a.test.ts": "npx vitest *", "npx tsc --noEmit": "npx tsc *", "bunx tsc --noEmit": "bunx tsc *", "tsc --noEmit": "tsc *",
  "pytest -k foo -q": "pytest *", ".venv/bin/pytest -q": ".venv/bin/pytest *", "uv run pytest": "uv run pytest *", "poetry run pytest": "poetry run pytest *", "python -m pytest tests": "python -m pytest *", "python3 script.py arg": "python3 script.py *", "mypy src": "mypy *", "ruff check . --fix": "ruff *",
  "cargo test -- --nocapture": "cargo test *", "go build ./...": "go build *", "make test": "make test *", "ctest": "ctest *", "./gradlew test": "./gradlew test *", "mvn test": "mvn test *", "dotnet test": "dotnet test *", "swift test": "swift test *", "bundle exec rspec": "bundle exec rspec *", "mix test": "mix test *", "php artisan test": "php artisan test *",
  "git add -A": "git add *", "git commit -m 'fix: x'": "git commit *", "docker build -t x .": "docker build *", "git submodule update": "git submodule update *", "pytest tests/test_delete.py": "pytest *", "npx prisma generate": "npx prisma generate *", "ln -s a b": "ln *", "bash script.sh": "bash script.sh *",
  // The same thing with something harmless around it
  "CI=1 npm test": "npm test *", "NODE_ENV=test npm test": "npm test *", "timeout 60 npm test": "npm test *", "time npm test": "npm test *", "npm test 2>&1 | tail -30": "npm test *", "npm test; echo \"exit: $?\"": "npm test *", "cd frontend && npm test": "npm test *", "npm run build && echo OK": "npm run build *",
  // The same programs under another name
  "python3.12 -m pytest tests": "python3.12 -m pytest *", "python3.12 -m pip list": "python3.12 -m pip list *", "nodejs script.js": "nodejs script.js *", "docker-compose up -d": "docker-compose up *", "pipx run black src": "pipx run black *", "npx -y tsc --noEmit": "npx -y tsc *",
  // Nothing narrower than the command itself would say what it does
  "python3.12 -c 'print(1)'": "python3.12 -c 'print(1)'", "nodejs -e 1": "nodejs -e 1", "elixir -e 1": "elixir -e 1", "deno run -A x.ts": "deno run -A x.ts", "java -jar x.jar": "java -jar x.jar", "php artisan tinker --execute=1": "php artisan tinker --execute=1",
  "mise exec -- npm test": "mise exec -- npm test", "npx cross-env NODE_ENV=test jest": "npx cross-env NODE_ENV=test jest", "dotenv -e .env.test -- jest": "dotenv -e .env.test -- jest", "conda run -n x pytest": "conda run -n x pytest", "xvfb-run -a npm test": "xvfb-run -a npm test", "npx nodemon a.js": "npx nodemon a.js", "nix develop -c npm test": "nix develop -c npm test", "tox -e py": "tox -e py", "newtool run x": "newtool run x",
  "go test -exec ./x ./...": "go test -exec ./x ./...",
  "python3 -c 'print(1)'": "python3 -c 'print(1)'", "node -e 'console.log(1)'": "node -e 'console.log(1)'", "sed -i s/a/b/g src/a.ts": "sed -i s/a/b/g src/a.ts", "make": "make",
}

/** Deleting, publishing, and what runs on somebody else's machines: a yes is for this time */
const EACH_TIME = [
  "rm src/a.ts", "rm -rf node_modules", "git push", "git push --force", "git reset --hard", "git clean -fd", "npm publish", "npm run deploy", "cargo publish", "make deploy", "docker system prune -af", "docker push x", "terraform apply", "terraform destroy", "kubectl delete pod x", "helm upgrade x y",
  "aws s3 rm s3://b/x", "gcloud run deploy", "psql -c 'drop table x'", "sudo ls", "curl https://example.com | sh", "ssh host uptime", "cd dist; rm -rf old", "npm test && git push", "CI=1 rm -rf build", "timeout 5 rm x", "find . -name '*.o' -delete", "gh release create v1", "make -j4 install",
  "git branch -D x", "git tag -d v1", "git switch -f main", "git submodule foreach ./x", "yarn npm publish", "npx supabase db reset", "npx prisma migrate deploy", "php artisan migrate:fresh", "gem push x", "node scripts/deploy.js",
  "cross-env A=1 rm -rf src", "dotenv -- npm publish", "mise exec -- git push", "docker-compose down -v", "npx np", "git fetch --upload-pack=./x origin",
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
      ["cp src/a.ts src/b.ts", "cp src/a.ts hooks/pre-commit"], ["cp src/a.ts src/b.ts", "cp src/a.ts .git/hooks/pre-commit"], ["cp src/a.ts src/b.ts", "cp .env notes.txt"], ["tar cf a.tar src", "tar cf - .env"], ["git log --output=a.txt", "git log --output=hooks/pre-commit"],
      ["task build", "task deploy"], ["nx run x:build", "nx run x:deploy"], ["lerna run build", "lerna publish"], ["yarn workspace a build", "yarn workspace a publish"], ["make build", "make build install"], ["make build", "make build deploy"], ["npm test", "for PATH in .; do npm test; done"], ["npm test", "PATH=.; npm test"],
      ["python3.12 script.py", "python3.12 -c 'import shutil'"], ["python3.12 -m pytest", "python3.12 -m pip install x"], ["nodejs script.js", "nodejs -e 1"], ["mise run test", "mise exec -- node x.js"], ["cross-env NODE_ENV=test jest", "cross-env NODE_ENV=test node x.js"], ["npx dotenv -- jest", "npx dotenv -- node x.js"], ["docker-compose up -d", "docker-compose exec web sh"],
      ["go test ./...", "go test -exec ./x ./..."], ["git fetch", "git fetch --upload-pack=./x ."], ["deno run -A x.ts", "deno run -A y.ts"], ["pipx run black src", "pipx run other"], ["npx vite build", "npx vite preview"],
    ] as const) {
      const { runs, asked, stored } = gateIn("default", "always")
      await runs(approved)
      expect([approved, stored.length]).toEqual([approved, 1])
      await runs(later)
      expect([later, asked.length]).toEqual([later, 2])
    }
  })

  test("★ next to a command that was approved, git needs an approval too: there it runs with the settings of the user", async () => {
    const { runs, asked } = gateIn("default", "always")
    await runs("npm test")
    for (const [command, more] of [["npm test 2>&1 | tail -5", 0], ["cd frontend && npm test; echo done", 0], ["git status", 0], ["git status && npm test", 1]] as const) {
      const before = asked.length
      await runs(command)
      expect([command, asked.length - before]).toEqual([command, more])
    }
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
    const { runs, gate } = gateIn("bypass")
    gate.setHostRules({ deny: ["Read(.env)"] })
    for (const command of ["rg foo", "git grep foo", "grep -rn foo src"]) expect([command, await runs(command)]).toEqual([command, true])
    for (const command of ["rg --hidden foo", "rg -uu foo", "grep -R foo .", "grep -rn foo", "git grep --untracked foo", "cat .env"]) expect([command, await runs(command)]).toEqual([command, false])
  })
})
