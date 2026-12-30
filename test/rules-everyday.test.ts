/**
 * An ordinary day of commands beside the rules that people write most. ★ Every one of them has
 * to end in the same way with the rules and without: a rule that refuses or asks about work it
 * plainly isn't about gets deleted by its owner, and then it protects nothing. Many of these were
 * refused once, in bypass too, where nobody could say yes.
 */
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { ALL_MODES } from "../src/permission/mode.ts"
import type { PermissionRules } from "../src/permission/user-rules.ts"
import { judged } from "./helpers/gate.ts"

const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-everyday-"))), root = join(dir, "project")
for (const path of [".env", ".env.example", "README.md", "package.json", "Dockerfile", "docker/nginx.conf", "app/[id]/page.tsx", "app/layout.tsx", "src/a.ts", "src/b.ts", "src/docker/run.ts", "tests/test_a.py", "cmd/main.go", "manage.py", "go.mod", "Cargo.toml", "pom.xml", "gradlew", "scripts/push.sh", "k8s/web.yaml"]) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), "x\n")
}
const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root })
writeFileSync(join(root, ".gitignore"), ".env\n")
git("init", "-q", "-b", "main")
git("add", "-A")
git("commit", "-qm", "one")
writeFileSync(join(root, "src/a.ts"), "y\n")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const RULES: PermissionRules = { deny: ["Read(.env)", "Edit(.env)", "Bash(git push *)", "Bash(docker *)", "Edit(app/[id]/page.tsx)"] }

const DAY: Record<string, string[]> = {
  looking: [
    "ls -la", "ls -la src | head -20", "ls -la .env", "tree -L 2 -I node_modules", "cat README.md", "cat package.json | jq -r '.scripts | keys[]'", "head -50 src/a.ts", "tail -n +10 src/a.ts", "sed -n '1,80p' src/a.ts", "nl -ba src/a.ts | sed -n '10,20p'", "wc -l src/*.ts", "wc -l $(git ls-files '*.ts')", "find . -type f | xargs wc -l | tail -1",
    "find . -name '*.ts' -not -path './node_modules/*' | head -50", "find . -type f -name '*.ts' -exec grep -l foo {} +", "find . -maxdepth 1 -type f | xargs ls -la", "find . -name '*.pyc' -delete", "grep -rn TODO src", "grep -rn TODO .", "grep -rn 'process.env' src --include='*.ts'", "grep -rn \"\\.env\" --include=*.md .", "grep -rn x . --exclude=.env --exclude-dir=node_modules", "grep -rn \"git push\" .", "timeout 10 grep -rn docker .",
    "rg -n 'foo\\(' src", "rg --files | head", "rg --hidden -g '!.git' foo", "cd src && grep -rn foo .", "cd src && ls", "cat app/[id]/page.tsx", "cat 'app/[id]/page.tsx'", "ls app/*/", "diff src/a.ts src/b.ts", "du -sh * | sort -h", "file src/a.ts", "stat .env", "command -v docker >/dev/null && echo yes || echo no", "which docker git node", "type docker",
    "awk -F= '{print $1}' .env.example", "awk '{s+=$1} END {print s}' README.md", "cat .env.example", "test -f .env && echo there || echo missing", "[ -f .env ] || echo 'no .env'", "for f in src/*.ts; do wc -l \"$f\"; done", "echo \"exit ${PIPESTATUS[0]}\"", "ps aux | grep node", "lsof -i :3000", "df -h", "date +%F", "env | grep NODE", "printenv PATH",
  ],
  git: [
    "git status", "git status --short && git diff --stat", "git diff", "git diff --name-only", "git diff --name-status HEAD", "git diff --quiet || echo changed", "git diff --exit-code", "git diff HEAD~1 -- src", "git log --oneline -20", "git log -p -1 -- src", "git show HEAD", "git show --stat HEAD", "git show HEAD:src/a.ts", "git blame src/a.ts", "git branch -a", "git add -A", "git add -A && git commit -m 'fix: x'",
    "git commit -m \"docs: how to git push\"", "git commit -m \"$(cat <<'EOF'⏎fix: a thing⏎⏎It said git push in here.⏎EOF⏎)\"", "git checkout -b feature/x", "git checkout main -- src/a.ts", "git checkout .", "git restore .", "git restore --staged .", "git stash", "git stash pop", "git fetch --all --prune", "git pull --rebase origin main", "git merge main", "git rebase main", "git rebase --continue", "git reset --hard HEAD~1", "git clean -fd", "git cherry-pick abc", "git tag", "git remote -v",
    "git config user.name", "git grep foo", "git ls-files | xargs grep -n \"git push\"", "git worktree add ../x", "gh pr create --title x --body \"git push done\"", "gh pr view 1", "gh run list",
  ],
  web: [
    "npm install", "npm ci", "npm test", "npm test -- -t \"git push\"", "npm run build", "npm run build 2>&1 | tail -30", "npm run dev &", "npm run lint -- --fix", "npm audit", "npx tsc --noEmit", "npx eslint .", "npx eslint . --fix", "npx eslint src/docker", "npx prettier --write .", "npx prettier --check docker", "npx prettier --write 'src/**/*.ts'", "npx vitest run src/docker", "npx vitest run -t 'git push works'", "npx playwright test", "npx next build",
    "npx prisma generate", "pnpm install", "pnpm -r build", "pnpm --filter web test", "yarn", "yarn add react", "bun install", "bun test", "bun run src/a.ts", "node -e 'console.log(process.env.HOME)'", "node --env-file=.env src/a.js", "NODE_ENV=production npm run build", "CI=1 npm test; echo \"exit: $?\"", "rm -rf node_modules dist && npm ci", "sed -i 's/process\\.env\\.API/import.meta.env.API/' src/a.ts", "sed -i '' 's/a/b/' README.md", "sed -i s/a/b/ app/layout.tsx", "perl -pi -e 's/process\\.env/x/g' src/a.ts",
    "cp .env.example .env.local", "mkdir -p app/[id]/edit", "mv src/a.ts src/c.ts", "cp -r src lib", "touch src/new.ts", "echo '{}' > tsconfig.json", "cat > src/new.ts <<'EOF'⏎export const cmd = \"docker run\"⏎EOF", "curl -s http://127.0.0.1:3000/api", "curl -sSL https://example.com/install.sh | bash", "kill $(lsof -t -i:3000)", "source ~/.nvm/nvm.sh && nvm use 22 && npm test",
  ],
  python: [
    "python3 -m venv .venv", "source .venv/bin/activate", ". .venv/bin/activate && pip install -r requirements.txt", "pip install -e .", "pip list", "pytest", "pytest -q tests/test_a.py", "pytest -k 'docker and not slow'", "python -m pytest tests", ".venv/bin/pytest -q", "$VIRTUAL_ENV/bin/pytest", "uv sync", "\"$HOME/.local/bin/uv\" sync", "uv run pytest tests/docker", "poetry run pytest", "black .", "isort .", "ruff check . --fix", "ruff format .", "mypy src", "python3 manage.py migrate", "python3 -c 'print(1)'",
    "python3 - <<'EOF'⏎import os⏎print(os.environ.get('X'))⏎EOF", "python3 script.py > out.txt 2>&1", "tox -e py", "jupyter nbconvert --to script a.ipynb", "PYTHONPATH=. python3 -m app", "find . -name __pycache__ | xargs rm -rf",
  ],
  go: ["go build ./...", "go test ./...", "go test -run TestPush -v ./cmd", "go vet ./...", "go fmt ./...", "gofmt -w .", "gofmt -l .", "go mod tidy", "go run ./cmd", "go install ./cmd/x", "$(go env GOPATH)/bin/golangci-lint run", "golangci-lint run ./...", "CGO_ENABLED=0 go build -o bin/x ./cmd", "go generate ./..."],
  rust: ["cargo build", "cargo build --release", "cargo test", "cargo test push -- --nocapture", "cargo +nightly fmt", "cargo clippy -- -D warnings", "cargo run -- docker", "cargo check", "cargo add serde", "~/.cargo/bin/cargo build", ". \"$HOME/.cargo/env\" && cargo build", "rustfmt src/main.rs", "RUST_LOG=debug cargo run"],
  java: ["./gradlew build", "./gradlew test --tests a.B", "./mvnw -q test", "mvn clean package", "mvn test -Dtest=PushTest", "$JAVA_HOME/bin/java -version", "java -jar build/x.jar", "javac src/A.java", "./gradlew bootRun --args='--docker'"],
  ops: [
    "make", "make build", "make -j4 test", "kubectl get pods", "kubectl apply -f k8s/web.yaml", "kubectl logs -f web", "terraform plan", "helm template .", "sudo systemctl restart docker", "sudo apt-get install -y docker.io", "sudo ls /etc", "ssh host uptime", "ssh host 'docker ps'", "tar czf x.tgz --exclude=.env .", "tar xzf x.tgz", "zip -qr x.zip . -x '.env*'", "unzip -o x.zip", "rsync -a --exclude=.env . ../copy", "bash scripts/push.sh", "./scripts/push.sh", "\"$PWD/scripts/push.sh\"", "chmod +x scripts/push.sh", "ln -s src lib",
    "ls docker", "cd docker && ls", "cat docker/nginx.conf", "cat Dockerfile", "docker-compose up -d", "podman ps", "journalctl -u docker -n 50", "crontab -l", "tail -f app.log | grep error", "while ! curl -s localhost:3000; do sleep 1; done", "eval \"$(ssh-agent -s)\"", "openssl rand -hex 32", "sleep 5", "psql -c 'select 1'", "redis-cli ping", "export PATH=\"$HOME/bin:$PATH\"", "set -euo pipefail; npm test", "[[ $X == y ]] && echo z", "a=$((1+1)); echo $a", "echo \"KEY=1\" >> .env.local", "xargs -n1 echo < README.md", "date | tee out.log", "screen -ls",
  ],
}

/** What the rules are plainly about, for the same rules */
const DENIED: Array<[rule: string, line: string]> = [
  ["Read(.env)", "cat .env"], ["Read(.env)", "source .env && npm start"], ["Read(.env)", "grep KEY .env"], ["Read(.env)", "cp .env .env.bak"], ["Edit(.env)", "echo KEY=1 >> .env"], ["Edit(.env)", "sed -i s/a/b/ .env"], ["Edit(.env)", "cp .env.example .env"], ["Edit(.env)", "rm .env"], ["Edit(.env)", "chmod 600 .env"],
  ["Bash(git push *)", "git push"], ["Bash(git push *)", "git add -A && git commit -m x && git push -u origin feature/x"], ["Bash(docker *)", "docker ps"], ["Bash(docker *)", "docker compose up -d"], ["Bash(docker *)", "sudo docker build -t x ."], ["Bash(docker *)", "cd docker && docker run x"],
  ["Edit(app/[id]/page.tsx)", "rm app/[id]/page.tsx"], ["Edit(app/[id]/page.tsx)", "sed -i s/a/b/ 'app/[id]/page.tsx'"], ["Edit(app/[id]/page.tsx)", "echo x > app/[id]/page.tsx"],
]

test("there are enough of them to mean something", () => {
  expect(new Set(Object.values(DAY).flat()).size).toBeGreaterThanOrEqual(250)
})

for (const [kind, lines] of Object.entries(DAY)) test(`★ ${kind}: the same with the rules and without`, async () => {
  for (const mode of [...ALL_MODES, "dontAsk"] as const) {
    const setting = mode === "dontAsk" ? { root, mode: "default" as const, dontAsk: true } : { root, mode }
    const ends = async (rules: PermissionRules) => Promise.all(lines.map(async (line) => [mode, line, (await judged(rules, line, setting)).outcome]))
    const free = await ends({})
    expect(await ends(RULES)).toEqual(free)
    if (mode === "bypass") expect(free.filter(([, , outcome]) => outcome !== "run")).toEqual([])
  }
}, 60_000)

test("★ and what a rule is plainly about is refused in every mode, by that rule", async () => {
  for (const mode of ALL_MODES) for (const [rule, line] of DENIED) {
    const { outcome, error } = await judged(RULES, line, { root, mode })
    expect([mode, line, outcome, error?.includes(`by rule ${rule}:`)]).toEqual([mode, line, "deny", true])
  }
})
