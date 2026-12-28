/**
 * Command-prefix arity dictionary — reduces a command with arguments to "the command as
 * a human would think of it".
 *
 * Ported from opencode packages/opencode/src/permission/arity.ts (MIT, Copyright (c)
 * 2025 opencode). Pure data, zero cost, very high payoff: without it, when the user
 * picks "always" it remembers the whole command with its arguments
 * (`git commit -m "fix the parser bug"`), and the next time the message is different it
 * asks again — as good as having no always at all. With it, that reduces to
 * `git commit *`.
 *
 * Rules: flags don't count as tokens, only subcommands do; longest prefix wins.
 */
import { LOOKING } from "./options.ts"

/** For programs whose every use is something else: `sed *` would be any change to any file */
const WHOLE = 99

const ARITY: Record<string, number> = {
  cat: 1,
  cd: 1,
  chmod: 1,
  chown: 1,
  cp: 1,
  echo: 1,
  env: 1,
  export: WHOLE,
  unset: WHOLE,
  alias: WHOLE,
  sed: WHOLE,
  // What shows any file it is given: the next one may be `.env`
  awk: WHOLE, less: WHOLE, more: WHOLE, bat: WHOLE, od: WHOLE, hexdump: WHOLE, xxd: WHOLE, base64: WHOLE, strings: WHOLE,
  grep: 1,
  kill: 1,
  killall: 1,
  ln: 1,
  ls: 1,
  mkdir: 1,
  mv: 1,
  ps: 1,
  pwd: 1,
  rm: 1,
  rmdir: 1,
  sleep: 1,
  source: 2,
  ".": 2,
  tail: 1,
  touch: 1,
  which: 1,
  bash: 2,
  sh: 2,
  zsh: 2,
  aws: 3,
  az: 3,
  bazel: 2,
  brew: 2,
  bun: 2,
  "bun run": 3,
  cargo: 2,
  "cargo add": 3,
  "cargo run": 3,
  cdk: 2,
  cf: 2,
  cmake: 2,
  composer: 2,
  consul: 2,
  "consul kv": 3,
  crictl: 2,
  deno: 2,
  "deno eval": WHOLE,
  "deno run": 3,
  "deno task": 3,
  doctl: 3,
  docker: 2,
  "docker builder": 3,
  "docker compose": 3,
  "docker container": 3,
  "docker image": 3,
  "docker network": 3,
  "docker volume": 3,
  "docker-compose": 2,
  elixir: 2,
  eksctl: 2,
  "eksctl create": 3,
  firebase: 2,
  flyctl: 2,
  gcloud: 3,
  gh: 3,
  git: 2,
  "git config": 3,
  "git remote": 3,
  "git stash": 3,
  "git bisect": 3,
  "git notes": 3,
  "git submodule": 3,
  "git worktree": 3,
  dart: 2,
  dotnet: 2,
  "dotnet nuget": 3,
  go: 2,
  "go run": 3,
  gradle: 2,
  gradlew: 2,
  gem: 2,
  flask: 2,
  "flask db": 3,
  alembic: 2,
  prisma: 2,
  "prisma migrate": 3,
  supabase: 2,
  helm: 2,
  heroku: 2,
  hugo: 2,
  ip: 2,
  "ip addr": 3,
  "ip link": 3,
  "ip netns": 3,
  "ip route": 3,
  kind: 2,
  "kind create": 3,
  kubectl: 2,
  "kubectl kustomize": 3,
  "kubectl rollout": 3,
  kustomize: 2,
  invoke: 2,
  java: 2,
  julia: 2,
  just: 2,
  task: 2,
  lerna: 2,
  "lerna run": 3,
  lua: 2,
  make: 2,
  mc: 2,
  "mc admin": 3,
  minikube: 2,
  mongosh: 2,
  mysql: 2,
  mix: 2,
  mvn: 2,
  mvnw: 2,
  ng: 2,
  npm: 2,
  "npm init": 3,
  "npm run": 3,
  "npm config": 3,
  "npm token": 3,
  "npm view": 3,
  nvm: 2,
  nx: 2,
  "nx run": 3,
  node: 2,
  openssl: 2,
  "openssl req": 3,
  "openssl x509": 3,
  pip: 2,
  pipenv: 2,
  pnpm: 2,
  "pnpm run": 3,
  perl: 2,
  php: 2,
  "php artisan": 3,
  "php artisan tinker": WHOLE,
  poe: 2,
  poetry: 2,
  podman: 2,
  "podman container": 3,
  "podman image": 3,
  psql: 2,
  pulumi: 2,
  "pulumi stack": 3,
  pyenv: 2,
  "pre-commit": 2,
  python: 2,
  "python -m": 3,
  "python -m pip": 4,
  "python manage.py": 3,
  "python manage.py shell": WHOLE,
  "python setup.py": 3,
  python3: 2,
  "python3 -m": 3,
  "python3 -m pip": 4,
  "python3 manage.py": 3,
  "python3 manage.py shell": WHOLE,
  "python3 setup.py": 3,
  rails: 2,
  "rails runner": WHOLE,
  rake: 2,
  Rscript: 2,
  rbenv: 2,
  "redis-cli": 2,
  ruby: 2,
  rustup: 2,
  serverless: 2,
  sfdx: 3,
  skaffold: 2,
  sls: 2,
  sst: 2,
  swift: 2,
  systemctl: 2,
  terraform: 2,
  "terraform workspace": 3,
  tmux: 2,
  "ts-node": 2,
  tsx: 2,
  turbo: 2,
  ufw: 2,
  uv: 2,
  vault: 2,
  "vault auth": 3,
  "vault kv": 3,
  vercel: 2,
  volta: 2,
  wp: 2,
  yarn: 2,
  "yarn run": 3,
  "yarn npm": 3,
  "yarn workspace": 4,
  // Checks and tests: every word behind them says what to look at, `-c` included
  ...Object.fromEntries("pytest jest vitest mocha ava eslint prettier stylelint oxlint tsc vue-tsc black isort mypy pyright flake8 pylint rubocop rspec phpunit phpstan ruff rustfmt gofmt shellcheck shfmt yamllint clang-format clang-tidy ctest".split(" ").map((name) => [name, 1])),
  biome: 2, "golangci-lint": 2, playwright: 2, cypress: 2, vite: 2, next: 2, eas: 2,
}

/** `python3.12`, `pypy3` and `nodejs` are programs the table knows, with the same `-c` and `-e` */
function kindOf(program: string): string {
  const name = program.slice(program.lastIndexOf("/") + 1), plain = name.replace(/-?\d[\d.]*$/, "")
  if (Object.hasOwn(ARITY, name)) return name
  return plain === "pypy" ? "python" : name === "nodejs" ? "node" : Object.hasOwn(ARITY, plain) ? plain : name
}

/**
 * Programs whose words name another program: `mise exec -- npm test`, `cross-env A=1 jest`. ★ A
 * yes to one of these is for the whole line, because `cross-env *` would be a yes to any program.
 */
const RUNS_OTHERS: ReadonlySet<string> = new Set((
  "mise rtx asdf conda mamba micromamba pixi direnv cross-env cross-env-shell dotenv dotenvx env-cmd xvfb-run dbus-run-session doppler op infisical chamber aws-vault teller nix nix-shell devbox devenv " +
  "nodemon concurrently watchexec entr reflex retry onchange chokidar foreman honcho tmux screen script time strace ltrace perf valgrind gdb lldb hyperfine nyc c8 coverage kcov faketime firejail bwrap " +
  "busybox toybox taskset chrt systemd-run setpriv caffeinate parallel xargs nice ionice nohup timeout setsid stdbuf watch"
).split(" "))
/** Of any program: options that take a program or its code */
const TAKES_PROGRAM = /^--?(?:exec|toolexec|vettool|upload-pack|receive-pack|to-command|use-compress-program|checkpoint-action|unzip-command|rsh|extcmd|eval|call|command)(?:=|$)/
/** Of a program the table doesn't have, where `-c` may just as well be a file */
const MAY_TAKE_CODE = /^(?:-[ce]|--(?:execute|cmd|run|script|code)(?:=.*)?|exec|eval|run)$/

/** How many words in front only say which environment the program behind them runs in */
export function runnerWords(texts: readonly string[]): number {
  const found = /^(?:(?:npx|pnpx|bunx|uvx)(?= |$)|(?:(?:uv|poetry|pipenv|pdm|hatch|rye|pipx) run|(?:npm|pnpm|yarn|bundle|bun) (?:exec|dlx|x))(?= |$))/.exec(texts.slice(0, 2).join(" "))
  let count = found ? found[0].split(" ").length : 0
  while (count > 0 && /^(?:-y|--yes)$/.test(texts[count] ?? "")) count++
  return count
}

/** How many words of `tokens` name the command, and by how many of them the dictionary knows it */
function known(tokens: readonly string[]): { size: number; key: number } {
  const [program = "", ...rest] = tokens, named = [kindOf(program), ...rest]
  for (let key = Math.min(tokens.length, 3); key > 0; key--) {
    const size = ARITY[named.slice(0, key).join(" ")]
    if (size !== undefined) return { size, key }
  }
  return { size: 1, key: 0 }
}

/** The "human-level command" prefix. Longest match wins; no match → first token only. */
export function prefix(tokens: string[]): string[] {
  return tokens.slice(0, known(tokens).size)
}

/**
 * Build the pattern used for always, e.g. `git commit *`.
 *
 * ⚠ Cases where the prefix would say yes to far more than was shown, so the pattern is the
 *   command itself: an option where the subcommand should be (`python -c …` became
 *   `python -c *`, any program at all) and a program without the word that says what it does
 *   (`node`, `make`). Settings stay in front, and behind `npx` or `uv run` the program is the
 *   next word. The same for whatever starts another program, by its name or by an option.
 */
export function alwaysPattern(tokens: string[]): string {
  const start = tokens.findIndex((token) => !ASSIGNMENT.test(token)), whole = tokens.join(" ")
  if (start < 0 || tokens.slice(0, start).some((token) => /["'\\$`]/.test(token))) return whole
  const from = start + runnerWords(tokens.slice(start)), { size, key } = known(tokens.slice(from)), end = from + size
  // Commands that only look run without a question. This one had something about it, like `cat .env`
  if (Object.hasOwn(LOOKING, tokens[from] ?? "") || /^(?:echo|printf|printenv|find|test|\[)$/.test(tokens[from] ?? "")) return whole
  if (end > tokens.length || tokens.slice(from + key, end).some((token) => token.startsWith("-"))) return whole
  if (RUNS_OTHERS.has(kindOf(tokens[from]!)) || tokens.slice(from + 1).some((token) => TAKES_PROGRAM.test(token) || (key === 0 && MAY_TAKE_CODE.test(token)))) return whole
  return tokens.slice(0, end).join(" ") + " *"
}

const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/

/** Programs that delete, stop or set up something outside the project, or change what others use */
const NEVER: ReadonlySet<string> = new Set((
  "rm rmdir unlink shred dd truncate kill killall pkill crontab at systemctl service launchctl iptables ufw mount umount " +
  "terraform tofu terragrunt pulumi kubectl helm skaffold kustomize aws az gcloud gsutil doctl eksctl flyctl fly heroku vercel netlify firebase wrangler serverless sls sst cdk cf sfdx vault consul ansible ansible-playbook " +
  "apt apt-get dnf yum pacman brew snap psql mysql mongosh redis-cli sqlite3 twine np sudo doas su ssh scp sftp curl wget nc"
).split(" "))
/** `npm run deploy:prod`, `./release.sh`, `docker push` */
const CONSEQUENCES = /(?:^|[:_./-])(?:deploy|flush|fresh|rollback|downgrade|yank|clear|(?:un)?publish|deprecate|release|upload|push|destroy|delete|drop|purge|prune|uninstall|remove|rmi?|kill|reset|wipe|erase)(?:$|[:_./-])/i
/** Programs with both kinds of subcommands. What isn't here asks every time */
const HARMLESS_PARTS: Record<string, RegExp> = {
  git: /^(?!push|reset|clean|checkout|switch|restore|rebase|filter-branch|update-ref|gc|config|branch|tag|submodule foreach|bisect run)/,
  docker: /^(?:build|ps|images|logs|inspect|pull|compose (?:up|build|logs|ps|pull|config))/, "docker-compose": /^(?:up|build|logs|ps|pull|config)/, podman: /^(?:build|ps|images|logs|inspect|pull)/,
  make: /^(?!.*\binstall)/, ninja: /^(?!.*\binstall)/, cmake: /^(?!.*\binstall)/, go: /^(?!install)/,
  gh: /^\S+ (?:view|list|status|diff|checks)/, glab: /^\S+ (?:view|list|status|diff)/,
}

/**
 * May a yes to this command hold for longer than once? Not for what deletes, publishes or
 * reaches machines: the next `terraform destroy` is another decision, and the button for it is
 * next to the one for `npm test`.
 */
export function mayLast(tokens: string[]): boolean {
  const pattern = alwaysPattern(tokens).replace(/ \*$/, ""), start = tokens.findIndex((token) => !ASSIGNMENT.test(token))
  // In a rule these are wildcards
  if (/[*?]/.test(pattern) || start < 0) return false
  const command = tokens.slice(start), words = command.slice(runnerWords(command))
  const program = kindOf(words[0] ?? ""), isNever = (words: readonly string[]) => NEVER.has(kindOf(words[0] ?? "")) || HARMLESS_PARTS[kindOf(words[0] ?? "")]?.test(words.slice(1).join(" ")) === false
  if (isNever(words)) return false
  // Any of the words behind it may be the program: `dotenv -- npm publish`, `cross-env A=1 rm -r x`
  if (RUNS_OTHERS.has(program)) {
    const inner = words.slice(1).join(" ").split(/[\s"'=;&|]+/).filter(Boolean)
    return !inner.some((word, at) => CONSEQUENCES.test(word) || isNever(inner.slice(at)))
  }
  // `npx supabase db reset`: the word that says so may stand behind those of the rule. Not in
  // `pytest tests/test_delete.py`, where the subcommands are over
  const end = words.findIndex((word, at) => at > 0 && !/^[a-z][\w:-]*$/i.test(word))
  return ![...pattern.split(/\s+/), ...words.slice(0, end < 0 ? undefined : end)].some((word) => CONSEQUENCES.test(word))
}
