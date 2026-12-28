/**
 * The user's rules against a shell line: the same command or the same file, reached in another
 * way. Each list is what once passed a rule, with ordinary work beside it that has to go on.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { PermissionGate, type PromptRequest } from "../src/permission/gate.ts"
import type { PermissionMode } from "../src/permission/mode.ts"
import type { PermissionRules } from "../src/permission/user-rules.ts"
import { scan } from "../src/tool/bash/scan.ts"
import type { AskInput } from "../src/tool/types.ts"

const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-rules-shell-")))
const run = (cwd: string, ...args: string[]) => { const out = Bun.spawnSync(["git", "-c", "user.name=a", "-c", "user.email=a@b.c", ...args], { cwd }); if (out.exitCode !== 0) throw new Error(out.stderr.toString()) }
/** A repository with these files committed, and then changed */
function repo(name: string, files: Record<string, string>, later: Record<string, string> = {}): string {
  const root = join(dir, name), put = (all: Record<string, string>) => { for (const [path, text] of Object.entries(all)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) } }
  put(files)
  run(root, "init", "-q", "-b", "main")
  run(root, "add", "-A")
  run(root, "commit", "-qm", "one")
  put(later)
  return root
}
const ROOT = repo("project", { "internal/plan.txt": "INTERNAL\n", "protected/a": "a\n", "src/a.ts": "a\n", "src/b.py": "b\n", "src/m.go": "", "README.md": "hi\n", victim: "v\n", "package.json": "{}", ".gitignore": ".env\nx.tar\n" })
writeFileSync(join(ROOT, ".env"), "KEY=1\n")
writeFileSync(join(ROOT, "src/a.ts"), "changed\n")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const bash = (command: string, workdir: string): AskInput => {
  const read = scan(command)
  return { permission: "bash", patterns: read.parseOk && read.segments.length > 0 ? read.segments.map((each) => each.raw) : [command], force: read.forceAsk, forbidAlways: read.forbidAlways, metadata: { command, workdir, shellPosix: true } }
}
/** ⏎ stands for a new line */
async function judged(rules: PermissionRules, command: string, { mode = "bypass", root = ROOT, workdir = root, dontAsk = false }: { mode?: PermissionMode; root?: string; workdir?: string; dontAsk?: boolean } = {}): Promise<{ outcome: string; error?: string; asked?: PromptRequest }> {
  let asked: PromptRequest | undefined
  const gate = new PermissionGate(async (request) => { asked = request; return "once" }, { root, rules: [rules], auto: async () => ({ allow: true }) })
  gate.setMode(mode, { dontAsk })
  return gate.ask(bash(command.replaceAll("⏎", "\n"), workdir)).then(() => ({ outcome: asked ? "ask" : "run", ...(asked ? { asked } : {}) }), (error: Error) => ({ outcome: error.message.includes("is set to deny") ? "deny" : "refused", error: error.message }))
}
type Expected = "deny" | "ask" | "run" | "refused" | "stopped"
async function all(expected: Expected, rules: PermissionRules, commands: string[], options: Parameters<typeof judged>[2] = {}): Promise<void> {
  for (const command of commands) expect([command, (await judged(rules, command, options)).outcome]).toEqual([command, expected === "stopped" ? expect.stringMatching(/^(?:ask|deny)$/) : expected])
}

describe("a rule about a command", () => {
  const rm = { deny: ["Bash(rm *)"] }

  test("★ holds for a shell that reads its commands, whatever options stand in front", async () => {
    const shells = ["bash", "bash -euo pipefail", "bash -o pipefail", "bash -O extglob", "bash --rcfile /dev/null", "bash -euo pipefail -s", "bash /proc/self/fd/0", "bash /dev/stdin", "rbash", "ash", "mksh", "exec bash", "env -i bash -o pipefail", "sudo -u bob bash", "busybox sh", "$SHELL"]
    await all("deny", rm, shells.map((shell) => `${shell} <<'EOF'⏎rm victim⏎EOF`))
    await all("stopped", rm, [...shells.map((shell) => `echo 'rm victim' | ${shell}`), "source /dev/stdin <<'EOF'⏎rm victim⏎EOF", ". /proc/self/fd/0 <<< 'rm victim'", "bash -euo pipefail < <(echo rm victim)", "bash <<EOF⏎$X victim⏎EOF"])
    await all("deny", rm, ["bash -euo pipefail <<< 'rm victim'", "bash -eo pipefail -c 'rm victim'", "bash -c -o pipefail 'rm victim'", "pwsh -c 'rm victim'", "$SHELL -c 'rm victim'"])
    await all("deny", { deny: ["Read(internal/**)"] }, ["bash -euo pipefail <<'EOF'⏎cat internal/plan.txt⏎EOF"])
    // An ask is as much a rule as a deny, and a script in a file is a script in a file
    await all("ask", { ask: ["Bash(rm *)"] }, ["bash -euo pipefail <<'EOF'⏎rm victim⏎EOF"])
    await all("run", rm, ["bash <<'EOF'⏎ls⏎EOF", "bash -euo pipefail <<'EOF'⏎set -x⏎npm test⏎EOF", "bash scripts/x.sh < notes", "bash -o pipefail scripts/x.sh", "bash -n scripts/x.sh", "cat <<'EOF'⏎rm victim⏎EOF", "python3 - <<'EOF'⏎print(1)⏎EOF"])
  })

  test("★ holds with options between its words", async () => {
    for (const [rule, commands] of Object.entries({
      "docker compose down *": ["docker compose -f x.yml down", "docker compose --profile x down -v", "docker --context prod compose down", "docker-compose down", "docker-compose -f x.yml down"],
      "npm run deploy *": ["npm run -s deploy", "npm -s run deploy", "npm --prefix . run deploy", "npm run --prefix . deploy", "npm run-script deploy", "npm run -w web deploy", "npm run \"deploy\""],
      "gh pr merge *": ["gh pr -R a/b merge 1", "gh -R a/b pr merge 1"], "aws s3 rm *": ["aws s3 --profile p rm s3://b", "aws --profile p s3 rm s3://b"],
      "kubectl delete *": ["kubectl -n prod delete pod x", "kubectl --namespace=prod delete pod x"], "npx prisma migrate reset *": ["npx --yes prisma migrate reset", "npx prisma migrate --schema x reset"],
      "git stash drop *": ["git stash -q drop"], "git branch -D *": ["git branch -q -D x"], "terraform destroy *": ["terraform -chdir=x destroy"], "python3 manage.py flush *": ["python3 -W ignore manage.py flush", "python3.12 manage.py flush"],
      "rm -rf *": ["rm -r -f x", "rm -fr x", "rm x -rf", "rm -v -rf x"], "git push --force *": ["git push origin main --force"], "git commit --no-verify *": ["git commit -m x --no-verify"],
    })) await all("deny", { deny: [`Bash(${rule})`] }, commands)
    await all("run", { deny: ["Bash(rm -rf *)", "Bash(docker compose down *)", "Bash(npm run deploy *)", "Bash(python3 -c *)"] }, ["rm -r x", "rm -f x", "docker compose -f down.yml up", "npm run build", "npm run predeploy", "python3 x.py -c y"])
  })

  test("★ `X:*` is `X …` and `X:…`, and settings in front count for a rule that has them", async () => {
    await all("deny", { deny: ["Bash(npm run deploy:*)", "Bash(NODE_ENV=production *)", "Bash(/usr/bin/shutdown *)"] }, ["npm run deploy", "npm run deploy --x", "npm run deploy:prod", "npm run -s deploy:prod", "NODE_ENV=production npm start", "A=1 NODE_ENV=production npm start", "export NODE_ENV=production", "shutdown now"])
    await all("run", { deny: ["Bash(npm run deploy:*)", "Bash(NODE_ENV=production *)"] }, ["npm run deployed", "NODE_ENV=test npm start"])
  })

  test("★ holds behind wrappers with options, and inside texts that another program hands to a shell", async () => {
    await all("deny", rm, [
      "npm --prefix . exec -- rm victim", "npm -w web exec -- rm victim", "npm --prefix . exec -c 'rm victim'", "npx --call='rm victim'", "npx -c 'rm victim'", "pnpm -r exec rm victim", "pnpm --filter web exec rm victim", "yarn --cwd sub exec rm victim", "yarn workspace a exec rm victim", "bun --cwd sub x rm victim",
      "uv --directory sub run rm victim", "poetry -C sub run rm victim", "bundle exec rm victim", "mise exec -- rm victim", "lerna exec -- rm victim", "env -S'rm victim'", "env --split-string='rm victim'",
      "git submodule --quiet foreach rm victim", "git submodule foreach --recursive 'rm victim'", "git filter-branch --tree-filter 'rm -f victim' HEAD", "git difftool -x 'rm victim' HEAD", "git difftool --extcmd='rm victim'", "git rebase -ix 'rm victim' main", "git rebase -x'rm victim' main", "git grep -O'rm victim' hi", "git -c core.pager='rm victim' log", "git config alias.x '!rm victim'", "find . -name x -exec rm {} \\;",
    ])
    await all("stopped", rm, ["tar --to-command='rm victim' -xf x.tar", "tar -I 'rm victim' -cf x.tar src", "ssh host rm victim", "GIT_EDITOR='rm victim' git commit", "go test -exec 'rm victim' ./...", "echo victim | xargs -I% sh -c 'rm %'", "xargs -I% % victim <<< rm", "echo rm | xargs sudo", "echo rm | xargs $X", "echo rm | xargs --what x", "parallel < list", "coproc rm victim", "a=(rm victim); \"${a[@]}\""])
    await all("run", rm, ["npm --prefix web exec -- tsc", "npx tsc --noEmit", "pnpm -r exec tsc", "git submodule --quiet foreach git status", "git difftool HEAD", "git commit -m 'rm victim'", "echo rm victim", "grep -rn 'rm ' src", "docker compose run web ls", "find . -name '*.ts' | xargs wc -l", "git ls-files | xargs -0 -n 1 -P4 grep -l foo", "seq 5 | xargs -I{} echo {}", "cut -d: -f1 x | xargs", "uv run pytest"])
  })
})

describe("a rule about files", () => {
  const hidden = { deny: ["Read(internal/**)"] }

  test("★ holds for what git shows of them, named or not", async () => {
    await all("deny", hidden, [
      "git log -p -- internal/plan.txt", "git log -p internal/plan.txt", "git log -p -1 -- internal", "git log -p -- ':(glob)internal/*'", "git show HEAD -- internal/plan.txt", "git show HEAD:internal/plan.txt", "git log -L1,1:internal/plan.txt", "git annotate internal/plan.txt", "git blame internal/plan.txt",
      "git -C internal log -p", "cd internal && git log -p", "git show HEAD:./plan.txt | cat; cd internal && git show HEAD:./plan.txt", "git format-patch -1 --stdout -- internal", "git archive HEAD internal", "git cat-file -p HEAD:internal/plan.txt", "git diff --no-index /dev/null internal/plan.txt", "git grep INTERNAL -- internal",
    ])
    // The first commit has the file in it, so the patch does
    await all("deny", hidden, ["git log -p", "git log -p -1", "git show", "git show HEAD"])
    for (const mode of ["default", "plan", "acceptEdits"] as const) await all("deny", hidden, ["git log -p -- internal/plan.txt", "git show HEAD"], { mode })
    await all("deny", hidden, ["git log -p -1"], { mode: "default", dontAsk: true })
    // Git is asked which files are in it, so what doesn't touch them stays what it was. Names alone are nobody's secret
    await all("run", hidden, ["git diff", "git diff -- src", "git log -p -- src", "git log --oneline -- internal", "git show --stat HEAD", "git diff --name-only HEAD", "git status", "git log --stat -3"], { mode: "default" })
  })

  test("★ what is added in the same line is not in what git was asked before", async () => {
    writeFileSync(join(ROOT, "internal/plan.txt"), "INTERNAL, changed\n")
    try {
      await all("deny", hidden, ["git diff", "git diff -- internal"])
      await all("stopped", hidden, ["git add internal/plan.txt && git diff --cached"])
    } finally { writeFileSync(join(ROOT, "internal/plan.txt"), "INTERNAL\n") }
  })

  test("★ holds for programs that write under a name of their own", async () => {
    await all("deny", { deny: ["Edit(protected/**)"] }, [
      "perl -0pi -e s/a/b/ protected/a", "perl -i.bak -pe s/a/b/ protected/a", "ruby -pi -e x protected/a", "sed -Ei s/a/b/ protected/a", "sed -n 'w protected/a' README.md", "awk '{print > \"protected/a\"}' README.md", "tar czf protected/a src", "tar -cf protected/a src", "tar xf x.tar --directory=protected", "zip -r protected/a.zip src", "unzip x.zip -d protected",
      "gzip protected/a", "gunzip protected/a.gz", "xz protected/a", "bzip2 protected/a", "split -b 10 README.md protected/x", "find src -name '*.ts' -exec cp {} protected \\;", "find README.md -fprintf protected/a x", "openssl rand -out protected/a 8", "openssl req -keyout protected/k -out x", "ssh-keygen -t ed25519 -f protected/k", "curl -sSLo protected/a https://x.example", "curl --output-dir protected -O https://x.example/a", "wget -qOprotected/a https://x.example", "cd protected && curl -O https://x.example/a",
      "gcc -o protected/a x.c", "npx tsc --outDir protected", "npx esbuild a.ts --outfile=protected/a", "python3 -m venv protected/venv", "git show HEAD:README.md > protected/a", "git archive -o protected/a HEAD", "git diff --output=protected/a", "git format-patch -o protected HEAD", "git apply --directory=protected x.patch", "git clone x protected/y", "git worktree add protected/w", "git rm -r --cached protected", "git mv protected/a b",
      "patch protected/a < x.patch", "patch -p1 <<'EOF'⏎--- a/protected/a⏎+++ b/protected/a⏎@@ -1 +1 @@⏎-a⏎+b⏎EOF", "chmod 600 protected/a", "ed -s protected/a <<< w", "vim -es '+wq' protected/a", "docker cp web:/x protected/a", "aws s3 cp s3://b/x protected/a", "pg_dump -f protected/a db", "ffmpeg -i in.mp4 protected/out.mp4", "yq -i '.a=1' protected/a", "script -c true protected/a", "rm -rf protected", "rm -rf ./*",
    ])
    await all("run", { deny: ["Edit(protected/**)"] }, ["cat protected/a", "pytest protected/test_a.py", "tar cf x.tar protected", "gzip -c protected/a", "tar tf protected/a.tar", "openssl dgst protected/a", "perl -ne 'print' protected/a", "docker cp protected/a web:/x", "curl -o x https://x.example", "node protected/a", "git log -p -- protected"])
  })
})

describe("ordinary work beside a rule about .env", () => {
  const env: PermissionRules = { deny: ["Read(.env)", "Edit(.env)"] }

  test("★ goes on where the file isn't among what the command works on", async () => {
    await all("run", env, [
      "cd src && grep -rn a .", "cd src; grep -rn a .", "grep -rn a src", "grep -rn a . --include='*.ts'", "grep -rn a . --exclude=.env", "grep -rn --exclude=.env --exclude-dir=node_modules a .", "rg a", "git grep a", "rsync -a --exclude=.env . ../copy", "tar czf x.tar --exclude=.env .", "tar --exclude='.env' -czf x.tar .", "cp -r src ../x",
      "black .", "ruff format .", "ruff check --fix .", "npx prettier --write .", "npx eslint . --fix", "gofmt -w .", "go fmt ./...", "npx prettier --write 'src/**/*.ts'", "git checkout .", "git checkout -- .", "git restore .", "git restore --staged .", "git reset --hard", "git clean -fd", "git add -A", "git diff", "npm test > out.log", "unzip x.zip", "bash <<'EOF'⏎npm test⏎EOF",
    ])
  })

  test("★ is refused with the file, the rule and another way where it is among them", async () => {
    const { outcome, error } = await judged(env, "grep -rn a .")
    expect(outcome).toBe("deny")
    for (const part of ["Read(.env)", '".env"', "`grep`"]) expect(error).toContain(part)
    await all("deny", env, ["grep -r a", "rg --hidden a", "cat .env", "cp -r . ../x", "tar czf x.tar .", "tar czf x.tar . --exclude=.env", "cd src && grep -rn a ..", "cd src && cat ../.env", "cd nowhere; cat .env", "rm -rf .", "rm -f .env", "git add x && cat .env"])
  })

  test("★ a program that goes through the folder of its own accord is a question that names the file", async () => {
    const cleaned = await judged(env, "git clean -fdx")
    expect([cleaned.outcome, cleaned.asked?.reasons?.join(" ")]).toEqual(["ask", expect.stringContaining(".env")])
    const typed: PermissionRules = { deny: ["Edit(src/a.ts)"] }
    for (const command of ["npx prettier --write .", "npx prettier --write src", "npx eslint --fix .", "git checkout .", "git restore .", "git reset --hard"]) {
      const found = await judged(typed, command)
      expect([command, found.outcome, found.asked?.reasons?.join(" ")]).toEqual([command, "ask", expect.stringContaining("Edit(src/a.ts)")])
    }
    // Named, it is refused as ever, and where nobody can answer the question it is no
    await all("deny", typed, ["npx prettier --write src/a.ts", "git checkout -- src/a.ts", "black src/a.ts"])
    await all("refused", typed, ["git checkout ."], { mode: "default", dontAsk: true })
    // b.py is no file of prettier's, m.go is as it was
    await all("run", { deny: ["Edit(src/b.py)", "Edit(src/m.go)"] }, ["npx prettier --write .", "git checkout ."])
  })

  test("a tracked .env that was changed is what `git checkout .` throws away", async () => {
    const root = repo("tracked", { ".env": "KEY=1\n", "a.txt": "a\n" }, { ".env": "KEY=2\n" })
    await all("ask", env, ["git checkout .", "git restore .", "git reset --hard", "git stash; git checkout ."], { root })
    await all("deny", env, ["git diff", "git show HEAD:.env", "git show HEAD"], { root })
    await all("run", env, ["git diff -- a.txt", "git checkout -- a.txt", "git clean -fdx"], { root })
  })
})

describe("an allow", () => {
  test("★ with a redirect overwrites nothing in a mode where edits are asked about", async () => {
    const rules = { allow: ["Bash(npm test *)", "Bash(echo *)"] }
    for (const command of ["npm test > src/a.ts", "echo x > README.md", "echo x >> README.md", "echo x &> new.log"]) {
      expect([command, (await judged(rules, command, { mode: "default" })).outcome]).toEqual([command, "ask"])
      expect([command, (await judged(rules, command, { mode: "default", dontAsk: true })).outcome]).toEqual([command, "refused"])
      expect([command, (await judged(rules, command, { mode: "acceptEdits" })).outcome]).toEqual([command, "run"])
    }
    await all("run", rules, ["npm test", "npm test > /dev/null 2>&1", "npm test 2>&1"], { mode: "default" })
    // The file may have an allow of its own, and stays protected where edits run by themselves
    await all("run", { allow: ["Bash(npm test *)", "Edit(*.log)"] }, ["npm test > out.log"], { mode: "default" })
    await all("ask", rules, ["echo x > .git/hooks/pre-commit", "echo x > ../out", "echo x > .env"], { mode: "acceptEdits" })
  })
})
