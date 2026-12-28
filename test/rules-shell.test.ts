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
mkdirSync(join(ROOT, "empty"))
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

describe("a rule about a command, as people write it most", () => {
  test("★ holds for a version, for the packages of the project and for a toolchain", async () => {
    await all("deny", { deny: ["Bash(npm publish *)", "Bash(vercel *)", "Bash(cargo publish *)", "Bash(changeset publish *)", "Bash(wrangler deploy *)", "Bash(supabase db reset *)", "Bash(prisma migrate reset *)", "Bash(ruff *)"] }, [
      "npx npm publish", "npx npm@latest publish", "npx vercel --prod", "npx vercel@latest --prod", "npx --yes vercel@39.1.0 --prod", "npx wrangler@4 deploy", "npx supabase@latest db reset", "pnpm dlx vercel@latest", "bunx vercel@latest", "uvx ruff@latest check", "uvx ruff==0.4 check", "pipx run ruff==0.4",
      "pnpm vercel --prod", "yarn vercel --prod", "bun wrangler deploy", "bun run wrangler deploy", "pnpm changeset publish", "npx @changesets/cli publish", "npx @changesets/cli@2 publish", "pnpm prisma migrate reset", "pnpm --filter db prisma migrate reset", "pnpm -C db prisma migrate reset", "yarn prisma migrate reset", "yarn workspace db prisma migrate reset", "yarn workspaces foreach -A run prisma migrate reset",
      "cargo +nightly publish", "rustup run nightly cargo publish", "corepack npm publish", "corepack pnpm vercel --prod", "npm publish", "cargo publish",
    ])
    await all("deny", { deny: ["Bash(npx vercel *)", "Bash(npm exec vercel *)"] }, ["npx vercel@latest --prod", "npm exec vercel@latest"])
    await all("run", { deny: ["Bash(vercel *)", "Bash(add *)", "Bash(run *)", "Bash(test *)"] }, ["pnpm add vercel", "yarn add vercel@latest", "npm install vercel", "bun add vercel", "pnpm --filter web build", "pnpm run build", "yarn workspace web build", "bun run build", "npx vercel-build"])
  })

  test("★ holds behind the names the GNU programs have on macOS", async () => {
    await all("deny", { deny: ["Bash(rm *)"] }, ["grm -rf victim", "gtimeout 5 rm victim", "genv A=1 rm victim", "arch -x86_64 rm victim", "xcrun rm victim", "chronic rm victim", "unbuffer rm victim", "gxargs rm < list", "flock lock env -u A -u B -u C -u D rm victim"])
    await all("deny", { deny: ["Edit(protected/**)", "Read(internal/**)"] }, ["gcp README.md protected/a", "gtar xf x.tar -C protected", "gsed -i s/a/b/ protected/a", "gcat internal/plan.txt"])
  })

  test("★ `-R`, `--recursive` and `--force` are the letters of `rm -rf`, and of a forced push", async () => {
    await all("deny", { deny: ["Bash(rm -rf *)"] }, ["rm -Rf x", "rm -fR x", "rm -R -f x", "rm --recursive --force x", "rm -r --force x", "rm --rec --fo x"])
    await all("deny", { deny: ["Bash(rm -r *)"] }, ["rm -R x", "rm -fR x", "rm --recursive x"])
    await all("deny", { deny: ["Bash(rm --recursive *)", "Bash(git push --force *)", "Bash(git commit --no-verify *)"] }, ["rm -rf x", "rm -R x", "git push -f", "git push origin main -f", "git push --forc origin main", "git -C . push -fu origin x", "git commit -nm x", "git commit --no-v -m x"])
    await all("run", { deny: ["Bash(rm -rf *)", "Bash(git push --force *)", "Bash(git commit --no-verify *)"] }, ["rm -R x", "rm --force x", "git push -n origin main", "git push --follow-tags", "git commit -m x", "git clean -n"])
  })

  test("★ is no rule against its words in quotes, nor against the exit code of a pipe", async () => {
    const push = { deny: ["Bash(git push *)"] }
    await all("run", push, [
      "timeout 10 grep -rn \"git push\" .", "git ls-files | xargs grep -n \"git push\"", "npm test -- -t \"git push\"", "npx vitest run -t \"git push works\"", "sudo -u bob grep -rn \"git push\" .", "nx run a:b --msg=\"git push\"", "pytest -k \"git push\"", "gh pr create --body \"git push\"",
      "npm test 2>&1 | tail -5; echo \"exit ${PIPESTATUS[0]}\"", "a=(x y); echo \"${a[@]}\" \"${a[1]}\" \"${#a[@]}\"",
    ])
    // Where a shell does get the text it is one, and behind a program that nobody here knows it may be
    await all("deny", push, ["watch \"git push\"", "watch -n 5 \"git push\"", "env -S \"git push\"", "npx -c \"git push\"", "npx --call=\"git push\"", "npm exec -c \"git push\"", "pnpm -c exec \"git push\"", "script -c \"git push\" x", "flock l -c \"git push\"", "timeout 5 sh -c \"git push\"", "parallel \"git push\" ::: a", "alias p=\"git push\""])
    await all("ask", push, ["concurrently \"npm run a\" \"git push\"", "npx concurrently -k \"npm run a\" \"git push\"", "env GIT_EDITOR=\"git push\" git commit", "echo ${x@P}", "echo ${a[$i]}"])
  })

  test("a list of files as long as it gets is read in no time, and asks nothing", async () => {
    const files = Array.from({ length: 1_500 }, (_, at) => `src/file${at}.ts`).join(" "), started = performance.now()
    await all("run", { deny: ["Bash(rm *)"] }, [`npx eslint ${files}`, `sudo tool ${files}`, `prettier --check ${files}`])
    await all("ask", { deny: ["Bash(rm *)"] }, [`env ${files.replaceAll("src/", "").replaceAll(".ts", "=1")} ls`])
    // It took five seconds for each of them, on a machine with nothing else to do
    expect(performance.now() - started).toBeLessThan(10_000)
  }, 40_000)
})

describe("a rule about files", () => {
  const hidden = { deny: ["Read(internal/**)"] }

  test("★ holds for what git shows of them, named or not", async () => {
    await all("deny", hidden, [
      "git log -p -- internal/plan.txt", "git log -p internal/plan.txt", "git log -p -1 -- internal", "git log -p -- ':(glob)internal/*'", "git show HEAD -- internal/plan.txt", "git show HEAD:internal/plan.txt", "git log -L1,1:internal/plan.txt", "git annotate internal/plan.txt", "git blame internal/plan.txt",
      "git -C internal log -p", "cd internal && git log -p", "git show HEAD:./plan.txt | cat; cd internal && git show HEAD:./plan.txt", "git format-patch -1 --stdout -- internal", "git archive HEAD internal", "git cat-file -p HEAD:internal/plan.txt", "git diff --no-index /dev/null internal/plan.txt", "git grep INTERNAL -- internal",
    ])
    // A folder of a commit is compared with all there is on the disk, and named from there
    for (const command of ["git diff HEAD:src", "git diff HEAD:src HEAD:internal", "git diff $(git rev-parse HEAD:internal)", "git diff HEAD^{tree}"]) expect([command, (await judged(hidden, command)).outcome]).not.toEqual([command, "run"])
    // The first commit has the file in it, so the patch does
    await all("deny", hidden, ["git log -p", "git log -p -1", "git show", "git show HEAD"])
    for (const mode of ["default", "plan", "acceptEdits"] as const) await all("deny", hidden, ["git log -p -- internal/plan.txt", "git show HEAD"], { mode })
    await all("deny", hidden, ["git log -p -1"], { mode: "default", dontAsk: true })
    // Git is asked which files are in it, so what doesn't touch them stays what it was. Names alone are nobody's secret
    await all("run", hidden, ["git diff", "git diff -- src", "git log -p -- src", "git log --oneline -- internal", "git show --stat HEAD", "git diff --name-only HEAD..HEAD", "git status", "git log --stat -3"], { mode: "default" })
  })

  test("★ what is added in the same line is not in what git was asked before", async () => {
    writeFileSync(join(ROOT, "internal/plan.txt"), "INTERNAL, changed\n")
    try {
      await all("deny", hidden, ["git diff", "git diff -- internal"])
      await all("stopped", hidden, ["git add internal/plan.txt && git diff --cached"])
    } finally { writeFileSync(join(ROOT, "internal/plan.txt"), "INTERNAL\n") }
  })

  test("★ holds for a search in a commit, and for what is said to stay out", async () => {
    await all("deny", hidden, [
      "git grep -n INTERNAL", "git grep -n INTERNAL HEAD", "git grep -e INTERNAL HEAD", "git --no-pager grep INTERNAL main", "git grep INTERNAL -- ':!src'", "git grep INTERNAL -- ':(exclude)src'", "git grep INTERNAL HEAD -- ':!src'", "cd src && git grep INTERNAL -- :/", "cd src && git grep INTERNAL -- ..",
      "git show 'HEAD@{2020-01-01 10:00:00}:internal/plan.txt'", "git show 'HEAD^{/a:b}:internal/plan.txt'", "git checkout-index -p internal/plan.txt", "git merge-file -p internal/plan.txt a b", "cat {internal,src}/plan.txt",
      "git interpret-trailers internal/plan.txt", "date -f internal/plan.txt", "file -f internal/plan.txt", "wc --files0-from=internal/plan.txt",
    ])
    await all("ask", hidden, ["git rev-list --all | xargs git grep INTERNAL", "git grep INTERNAL $(git rev-parse HEAD)", "git show ':/one'", "git show 'HEAD^{/one}'", "git difftool -y -x cat HEAD~2", "git fast-export HEAD", "git add -p", "git checkout -p HEAD~1", "git restore -p .", "git commit --dry-run -v"])
    await all("run", hidden, ["git grep a -- src", "git grep a HEAD -- src", "git grep a -- ':!internal'", "git grep internal src", "git grep -A 3 internal src", "cd src && git grep a HEAD", "git add -u", "git commit -am fixup", "git stash push -m x", "date +%s"])
  })

  test("★ holds for a file that only older commits have", async () => {
    const root = repo("gone", { "internal/old.txt": "OLD\n", "a.txt": "a\n" })
    run(root, "rm", "-q", "internal/old.txt")
    run(root, "commit", "-qm", "two")
    await all("deny", hidden, ["git show", "git show --exit-code", "git show > out", "git log -p | head > out", "git show HEAD~1:internal/old.txt"], { root })
    await all("ask", hidden, ["git grep OLD HEAD~1", "git format-patch --stdout HEAD~1", "git -c a.b=c show", "GIT_DIR=.git git show"], { root })
    await all("run", hidden, ["git show --stat", "git grep a", "git diff"], { root })
  })

  test("★ holds for what an archive, a link or a tool puts into the folder it runs in", async () => {
    await all("deny", { deny: ["Edit(protected/**)"] }, [
      "cd protected && tar xf ../x.tar", "tar cf - src | (cd protected && tar xf -)", "tar xf x.tar protected/n", "unzip -qo x.zip 'protected/*'", "cd protected && unzip ../x.zip", "cd protected && 7z x ../x.7z", "git config -f protected/a x.y z", "git config --file=protected/a x.y z", "python3 -m json.tool package.json protected/j", "cd protected && npm init -y", "cd protected && git init", "npm pack --pack-destination protected", "git checkout-index --prefix=protected/ -a",
      "ln -s ../protected/a src/l; echo X > src/l", "ln -s ../protected src/l && cp README.md src/l/a", "ln -s \"$PWD/protected/a\" l; tee l < README.md", "cd src && ln -s ../protected/a && echo X > a", "ln protected/a src/h", "cp -l protected/a src/h", "find . -name protected -exec rm -rf {} +", "find . -type d -name protected | xargs rm -rf", "chmod 000 protected", "rmdir protected", "echo x > protected/{a,b}",
      "sed -n 'wprotected/a' README.md", "sed -n 's/a/b/gw protected/a' README.md", "sed --expression='w protected/a' README.md", "gawk -i inplace '{print}' protected/a",
    ])
    await all("run", { deny: ["Edit(protected/**)", "Edit(src/**/gen)"] }, ["tar xf x.tar", "tar xf x.tar dist", "unzip x.zip", "git config -f protected/a --get x.y", "ln -s ../protected/a src/l", "ln -s ../protected/a src/l; cat src/l", "ln README.md src/h", "mkdir -p src", "chmod 755 src", "sed 's/new w protected\\/a/x/' README.md", "sed 'y/abw/xyz/' README.md"])
  })

  test("★ holds for programs that write under a name of their own", async () => {
    await all("deny", { deny: ["Edit(protected/**)"] }, [
      "perl -0pi -e s/a/b/ protected/a", "perl -i.bak -pe s/a/b/ protected/a", "ruby -pi -e x protected/a", "sed -Ei s/a/b/ protected/a", "sed -n 'w protected/a' README.md", "awk '{print > \"protected/a\"}' README.md", "tar czf protected/a src", "tar -cf protected/a src", "tar xf x.tar --directory=protected", "zip -r protected/a.zip src", "unzip x.zip -d protected",
      "gzip protected/a", "gunzip protected/a.gz", "xz protected/a", "bzip2 protected/a", "split -b 10 README.md protected/x", "find src -name '*.ts' -exec cp {} protected \\;", "find README.md -fprintf protected/a x", "openssl rand -out protected/a 8", "openssl req -keyout protected/k -out x", "ssh-keygen -t ed25519 -f protected/k", "curl -sSLo protected/a https://x.example", "curl --output-dir protected -O https://x.example/a", "wget -qOprotected/a https://x.example", "cd protected && curl -O https://x.example/a",
      "gcc -o protected/a x.c", "npx tsc --outDir protected", "npx esbuild a.ts --outfile=protected/a", "python3 -m venv protected/venv", "git show HEAD:README.md > protected/a", "git archive -o protected/a HEAD", "git diff --output=protected/a", "git format-patch -o protected HEAD", "git apply --directory=protected x.patch", "git clone x protected/y", "git worktree add protected/w", "git rm -r --cached protected", "git mv protected/a b",
      "patch protected/a < x.patch", "patch -p1 <<'EOF'⏎--- a/protected/a⏎+++ b/protected/a⏎@@ -1 +1 @@⏎-a⏎+b⏎EOF", "chmod 600 protected/a", "ed -s protected/a <<< w", "vim -es '+wq' protected/a", "docker cp web:/x protected/a", "aws s3 cp s3://b/x protected/a", "pg_dump -f protected/a db", "ffmpeg -i in.mp4 protected/out.mp4", "yq -i '.a=1' protected/a", "script -c true protected/a", "rm -rf protected", "rm -rf ./*",
      "mv empty protected/", "mkfifo protected/f", "mktemp --tmpdir=protected", "xxd -r - protected/a", "objcopy README.md protected/a", "curl --trace protected/a https://x.example",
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

  test("★ goes on where the name is only a part of the code, and where nothing is named", async () => {
    await all("run", env, [
      "sed -i 's/process\\.env\\.API/import.meta.env.API/' src/a.ts", "sed -n '/process\\.env/p' src/a.ts", "sed -E -e 's/\\.env/x/' README.md", "sed -i '' 's/a/b/' README.md", "sed -i '' -e 's/a/b/' README.md", "sed -i .bak 's/process\\.env/x/' README.md", "sed '' README.md", "sed -i \"s/$OLD/$NEW/\" README.md",
      "awk -F= '{print $1}' README.md", "awk -F '=' '{print $1}' README.md", "awk '/\\.env/ {print FILENAME}' README.md", "perl -ne 'print if /process\\.env\\./' src/a.ts", "perl -pi -e 's/process\\.env/x/g' src/a.ts", "ruby -ne 'puts $_ if /\\.env/' README.md", "cat ''", "touch ''", "mkdir -p src .", "chmod 755 .",
    ])
    // With a rule for a whole folder, too
    await all("run", { deny: ["Edit(protected/**)"] }, ["sed -i '' 's/a/b/' README.md", "find . -name '*.log' -not -path './node_modules/*' -delete", "sed -i '' -e 's/a/b/' src/a.ts"])
    await all("deny", env, ["sed -n p .env", "sed -ne p .env", "sed -n -e p -- .env", "sed -i '' 's/a/b/' .env", "sed -i.bak 's/a/b/' .env", "sed -n '1r .env' README.md", "sed -f .env README.md", "awk 1 .env", "awk -F= '{print}' .env", "awk -f .env README.md", "perl -pe 1 .env", "perl .env", "perl -lne print .env", "ruby -pi -e x .env"])
  })

  test("★ goes on where a `find` leaves the file out, and asks where that shows only when it runs", async () => {
    await all("run", env, [
      "find . -type f -name '*.ts' -not -path './node_modules/*' | xargs wc -l", "find . -type f -name '*.ts' ! -path '*/node_modules/*' -print0 | xargs -0 sed -i 's/a/b/'", "find . -name '*.log' -not -path './node_modules/*' -delete", "find . \\( -name '*.js' -o -name '*.ts' \\) | xargs grep -l foo", "find . -name '*.js' -o -name '*.ts' | xargs grep -l foo",
      "find . -iname '*.ts' -exec grep -l foo {} \\;", "find . -name src -prune -o -name '*.md' -print | xargs grep foo", "find . -path ./src -prune -o -type f -name '*.md' -print | xargs grep foo", "find . -type f -path './src/*' | xargs grep foo", "find . -type d -empty -delete", "find . -type d -exec chmod 755 {} +", "find . -maxdepth 1 -type f -not -name '.*' -exec cat {} +", "find . -name '*.pyc' -o -name __pycache__ | xargs rm -rf", "find . -type f -name '*.md' -size +1k -exec cat {} +",
    ])
    await all("deny", env, ["find . -type f | xargs cat", "find . -name '.e*' -exec cat {} +", "find . -not -name '*.ts' -type f | xargs cat", "find . -maxdepth 1 -type f -exec cat {} +", "find . -iname '.ENV' -delete", "find . \\( -name x -o -name .env \\) -exec rm {} \\;", "find . -name src -prune -o -type f -print | xargs cat"])
    await all("ask", env, ["find . -type f -size +1k -exec cat {} +", "find . -type f -mmin -5 | xargs rm", "find . -regex '.*x' -exec cat {} +", "find . -name '[.]env' -exec cat {} +", "find . -type f -newer README.md -delete"])
  })

  test("★ goes on where the pattern of what stays out covers it", async () => {
    await all("run", env, ["grep -rn foo --exclude='.env*' .", "grep -rn foo --include=*.{ts,tsx} .", "grep -rn foo --exclude-dir={node_modules,dist} src", "rsync -a . h:/srv --exclude '.env*'", "zip -qr x.zip . -x '.env*'", "zip -qr x.zip . -x '*.env'", "tar --exclude='.env*' -czf x.tgz .", "rg --hidden -g '!.env' foo"])
    await all("deny", env, ["grep -rn foo --exclude='*.ts' .", "zip -qr x.zip . -x 'src/*'", "rsync -a . h:/srv --exclude '*.log'", "rg --hidden -g '!.env' -g '*' foo", "cp {.env,README.md} /tmp"])
    await all("ask", env, ["rsync -a . h:/srv --exclude-from=.gitignore", "tar czf x.tgz --exclude-from=.gitignore ."])
    // The folder is a part of the name in the archive
    const root = repo("nested", { "conf/.env": "KEY=1\n" })
    await all("deny", env, ["zip -qr x.zip conf -x .env"], { root })
    await all("run", env, ["zip -qr x.zip conf -x conf/.env"], { root })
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

  test("★ to look at things writes no file on the side, and one to write reaches no hook", async () => {
    const looks = { allow: ["Bash(git diff *)", "Bash(git log:*)", "Bash(git show *)", "Bash(sed *)", "Bash(awk *)", "Bash(sort *)", "Bash(tree *)"] }, options = { mode: "default", dontAsk: true } as const
    await all("refused", looks, [
      "git diff --no-index --output=README.md /dev/null package.json", "git diff --no-index --output=.git/hooks/pre-commit /dev/null README.md", "git log --output=package.json -1", "git show --outpu=package.json", "sort -o package.json README.md", "tree -o package.json",
      "sed -n 'w .git/hooks/y' README.md", "sed -n 'w.git/hooks/y' README.md", "sed -n 's/h/x/gw src/a.ts' README.md", "sed '1e touch PWNED' README.md", "sed 's/h/touch PWNED/e' README.md", "sed -f script.sed README.md", "sed -n \"$(cat script)\" README.md", "awk '{print > \"src/a.ts\"}' README.md", "awk -v f=src/a.ts '{print > f}' README.md", "awk 'BEGIN{system(\"touch PWNED\")}'", "awk 'BEGIN{\"id\" | getline x}'",
    ], options)
    await all("run", looks, ["git diff --exit-code", "git log --format=%h -3", "sed -n '/a/,/b/p' README.md", "sed -e 's/a/b/g' -e '/^#/d' README.md", "sed 's|w x|r y|' README.md", "sed -n 'w /dev/stdout' README.md", "sed '/x/{s/a/b/;p}' README.md", "awk '$3 > 100 {print $1}' README.md", "awk -F: '{n[$1]++} END {for (k in n) print k, n[k]}' README.md", "sort -u README.md"], options)
    const writes = { allow: ["Bash(cp *)", "Bash(tee *)", "Bash(tar *)", "Bash(go build *)", "Bash(git archive *)"] }
    await all("run", writes, ["cp README.md src/c.md", "tar czf x.tgz src", "go build -o bin/x ./cmd", "git archive -o x.tar HEAD"], options)
    await all("refused", writes, ["cp README.md .git/hooks/pre-commit", "cp README.md .env", "tar xf x.tar -C .git", "go build -o .git/hooks/pre-commit ./cmd", "git archive -o .husky/pre-push HEAD", "ln -s .git/hooks h; cp README.md h/pre-commit"], options)
    // Nor was it one for any other program
    const work = { allow: ["Bash(git fetch *)", "Bash(git grep *)", "Bash(git clone *)", "Bash(tar *)", "Bash(split *)", "Bash(man *)", "Bash(fd *)", "Bash(go test *)"] }
    await all("run", work, ["git fetch --all", "git grep -n a", "git clone https://x.example/y", "tar czf x.tgz src", "split -l 1 README.md", "man ls", "fd a", "go test ./..."], options)
    await all("refused", work, ["git fetch --upload-pac=./x .", "git grep -O./x a", "git grep --open=./x a", "git clone -c core.sshCommand=./x https://x.example/y", "tar cf x.tar src --checkpoint=1 --checkpoint-act=exec=./x", "tar cf x.tar src --info-script=./x", "split --fil=./x README.md", "man -P ./x ls", "fd a -x ./x", "go test -exec ./x ./..."], options)
    await all("run", { allow: ["Bash(cp *)", "Edit(.git/hooks/**)"] }, ["cp README.md .git/hooks/pre-commit"], options)
  })
})
