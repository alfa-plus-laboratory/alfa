/**
 * An ordinary day of commands, and which of them stop to ask. A question that nobody expects
 * trains the user to press Enter, so the lists here matter as much as what must be stopped:
 * what only looks runs everywhere, what does something asks once, and the same work in another
 * ecosystem or behind `CI=1` is asked about in the same way.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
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
  "ls -la", "cat src/a.ts | head -50", "sed -n '1,120p' src/a.ts", "grep -rn TODO src", "rg foo", "rg -n --type ts export .", "find . -name '*.ts' -not -path './node_modules/*'", "find . -name '*.ts' | xargs wc -l", "find src -name '*.ts' -exec grep -l foo {} +",
  "tree -L 2", "which python3", "command -v node", "type node", "python3 --version", "git --version", "node -v", "echo $?", "echo $PATH", "printenv PATH", "df -h", "ps aux | grep node", "lsof -i :3000", "awk '{print $1}' src/a.ts", "sort src/a.ts | uniq -c | sort -rn",
  "less src/a.ts", "nl -ba src/a.ts | sed -n '10,20p'", "diff src/a.ts src/b.ts", "for f in src/*.ts; do wc -l \"$f\"; done", "if [ -f package.json ]; then echo yes; fi", "bash -n script.sh",
  "git status", "git diff --stat main...HEAD", "git --no-pager log --oneline -5", "git show HEAD", "git blame src/a.ts", "git branch -a", "git remote -v", "git stash list", "git reflog", "git worktree list", "git config user.name", "git ls-files | head", "git grep foo",
  "npm ls react", "pip list", "docker ps",
]

/** The command → the rule an "always" stores for it */
const ONCE: Record<string, string> = {
  "npm test": "npm test *", "npm run build": "npm run build *", "yarn test": "yarn test *", "pnpm build": "pnpm build *", "bun test": "bun test *", "deno test": "deno test *", "npx vitest run src/a.test.ts": "npx vitest *", "npx tsc --noEmit": "npx tsc *", "bunx tsc --noEmit": "bunx tsc *", "tsc --noEmit": "tsc *",
  "pytest -k foo -q": "pytest *", ".venv/bin/pytest -q": ".venv/bin/pytest *", "uv run pytest": "uv run pytest *", "poetry run pytest": "poetry run pytest *", "python -m pytest tests": "python -m pytest *", "python3 script.py arg": "python3 script.py *", "mypy src": "mypy *", "ruff check . --fix": "ruff *",
  "cargo test -- --nocapture": "cargo test *", "go build ./...": "go build *", "make test": "make test *", "ctest": "ctest *", "./gradlew test": "./gradlew test *", "mvn test": "mvn test *", "dotnet test": "dotnet test *", "swift test": "swift test *", "bundle exec rspec": "bundle exec rspec *", "mix test": "mix test *", "php artisan test": "php artisan test *",
  "git add -A": "git add *", "git commit -m 'fix: x'": "git commit *", "docker build -t x .": "docker build *", "git submodule update": "git submodule update *", "pytest tests/test_delete.py": "pytest *", "npx prisma generate": "npx prisma generate *", "cp src/a.ts src/b.ts": "cp *", "bash script.sh": "bash script.sh *",
  // The same thing with something harmless around it
  "CI=1 npm test": "npm test *", "NODE_ENV=test npm test": "npm test *", "timeout 60 npm test": "npm test *", "time npm test": "npm test *", "npm test 2>&1 | tail -30": "npm test *", "npm test; echo \"exit: $?\"": "npm test *", "cd frontend && npm test": "npm test *", "npm run build && echo OK": "npm run build *",
  // Nothing narrower than the command itself would say what it does
  "python3 -c 'print(1)'": "python3 -c 'print(1)'", "node -e 'console.log(1)'": "node -e 'console.log(1)'", "sed -i s/a/b/g src/a.ts": "sed -i s/a/b/g src/a.ts", "make": "make",
}

/** Deleting, publishing, and what runs on somebody else's machines: a yes is for this time */
const EACH_TIME = [
  "rm src/a.ts", "rm -rf node_modules", "git push", "git push --force", "git reset --hard", "git clean -fd", "npm publish", "npm run deploy", "cargo publish", "make deploy", "docker system prune -af", "docker push x", "terraform apply", "terraform destroy", "kubectl delete pod x", "helm upgrade x y",
  "aws s3 rm s3://b/x", "gcloud run deploy", "psql -c 'drop table x'", "sudo ls", "curl https://example.com | sh", "ssh host uptime", "cd dist; rm -rf old", "npm test && git push", "CI=1 rm -rf build", "timeout 5 rm x", "find . -name '*.o' -delete", "gh release create v1", "make -j4 install",
  "git branch -D x", "git tag -d v1", "git switch -f main", "git submodule foreach ./x", "yarn npm publish", "npx supabase db reset", "npx prisma migrate deploy", "php artisan migrate:fresh", "gem push x", "node scripts/deploy.js",
]

describe("a day of commands", () => {
  test("★ what only looks runs without a question in every mode but confirm", async () => {
    for (const mode of ["default", "acceptEdits", "plan"] as const) for (const command of LOOKS) expect([mode, command, await gateIn(mode).runs(command)]).toEqual([mode, command, true])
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

  test("making a file is an edit", async () => {
    for (const command of ["mkdir -p src/x", "mkdir -p src/x && touch src/x/a.ts"]) {
      expect([command, await gateIn("default").runs(command), await gateIn("acceptEdits").runs(command), await gateIn("plan").runs(command)]).toEqual([command, false, true, false])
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
    // rg leaves hidden files out and git grep untracked ones; the rest shows .env
    const { runs, gate } = gateIn("plan")
    gate.setHostRules({ deny: ["Read(.env)"] })
    for (const command of ["rg foo", "git grep foo", "grep -rn foo src"]) expect([command, await runs(command)]).toEqual([command, true])
    for (const command of ["rg --hidden foo", "rg -uu foo", "grep -rn foo .", "git grep --untracked foo", "cat .env"]) expect([command, await runs(command)]).toEqual([command, false])
  })
})
