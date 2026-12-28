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
import { CHECKS, PASSES_ON, programName } from "./programs.ts"
import { plain, strays } from "./strays.ts"

/** For programs whose every use is something else: `sed *` would be any change to any file */
const WHOLE = 99

const ARITY: Record<string, number> = {
  cat: 1,
  cd: 1,
  chmod: 1,
  chown: 1,
  cp: 1,
  echo: 1,
  export: WHOLE,
  unset: WHOLE,
  alias: WHOLE,
  sed: WHOLE,
  // What shows any file it is given: the next one may be `.env`
  awk: WHOLE, less: WHOLE, more: WHOLE, bat: WHOLE, od: WHOLE, hexdump: WHOLE, xxd: WHOLE, base64: WHOLE, strings: WHOLE,
  // Editors run what stands behind `+` or `!`, and these work with keys or on another machine
  vi: WHOLE, vim: WHOLE, nvim: WHOLE, view: WHOLE, ex: WHOLE, ed: WHOLE, emacs: WHOLE, nano: WHOLE, "ssh-keygen": WHOLE, gpg: WHOLE, rsync: WHOLE,
  ag: 1, ack: 1, fd: 1, fdfind: 1,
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
  bundle: 2,
  "bun run": 3,
  cargo: 2,
  "cargo add": 3,
  "cargo run": 3,
  "cargo watch": WHOLE,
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
  "docker buildx": 3,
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
  "git difftool": WHOLE,
  "git lfs": 3,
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
  "go mod": 3,
  "go tool": 3,
  "go work": 3,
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
  "python -m json.tool": WHOLE,
  "python manage.py": 3,
  "python manage.py shell": WHOLE,
  "python setup.py": 3,
  python3: 2,
  "python3 -m": 3,
  "python3 -m pip": 4,
  "python3 -m json.tool": WHOLE,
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
  ...Object.fromEntries(CHECKS.map((name) => [name, 1])),
  biome: 2, "golangci-lint": 2, playwright: 2, cypress: 2, vite: 2, next: 2, eas: 2,
}

const TESTS: ReadonlySet<string> = new Set(CHECKS)

/** `python3.12`, `pypy3` and `nodejs` are programs the table knows, with the same `-c` and `-e` */
function kindOf(program: string): string {
  const name = programName(program), plain = name.replace(/-?\d[\d.]*$/, "")
  if (Object.hasOwn(ARITY, name)) return name
  return plain === "pypy" ? "python" : name === "nodejs" ? "node" : Object.hasOwn(ARITY, plain) ? plain : name
}

/**
 * Programs whose words name another program: `mise exec -- npm test`, `cross-env A=1 jest`. ★ A
 * yes to one of these is for the whole line, because `cross-env *` would be a yes to any program.
 */
const RUNS_OTHERS: ReadonlySet<string> = new Set([...PASSES_ON, ...(
  "mise rtx asdf conda mamba micromamba pixi direnv cross-env cross-env-shell dotenv dotenvx env-cmd xvfb-run dbus-run-session doppler op infisical chamber aws-vault teller nix nix-shell devbox devenv " +
  "nodemon concurrently watchexec entr reflex retry onchange chokidar foreman honcho tmux screen perf valgrind gdb lldb hyperfine nyc c8 coverage kcov faketime firejail bwrap ccache sccache distcc expect osascript parallel"
).split(" ")])
/** Of a program the table doesn't have, where `-c` may just as well be a file */
const MAY_TAKE_CODE = /^(?:-[ce]|--(?:execute|cmd|run|script|code|config(?:-\w+)?)(?:=.*)?|exec|eval|run)$/
/** Such a program says with its name that it runs another one */
const WRAPPER = /(?:^|[-_.])(?:env|exec|wrap(?:per)?|with|sudo|timeout|nohup|watch|limit|shell|runner)(?:$|[-_.])/
/** Among the words of such a program: `newtool a -- npm test` */
const isProgram = (word: string): boolean => { const name = kindOf(word); return word !== "." && (Object.hasOwn(ARITY, name) || RUNS_OTHERS.has(name) || NEVER.has(name)) }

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
    const name = named.slice(0, key).join(" ")
    if (Object.hasOwn(ARITY, name)) return { size: ARITY[name]!, key }
  }
  // Most programs with a plain word behind them have subcommands: `svn status` is no `svn commit`
  return { size: /^[a-z][a-z-]*$/.test(rest[0] ?? "") ? 2 : 1, key: 0 }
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
 *   next word. The same for whatever starts another program, by its name or by an option, and
 *   for all else in strays.ts.
 *
 * @param tokens The words as they stand in the line, quotes included
 */
export function alwaysPattern(tokens: string[]): string {
  return narrowed(tokens) ?? tokens.join(" ")
}

/** undefined = nothing narrower than the command itself */
function narrowed(tokens: string[]): string | undefined {
  const start = tokens.findIndex((token) => !ASSIGNMENT.test(token))
  if (start < 0 || tokens.slice(0, start).some((token) => /["'\\$`]/.test(token))) return undefined
  const from = start + runnerWords(tokens.slice(start)), program = kindOf(tokens[from] ?? ""), skipped = toolchain(program, tokens[from + 1])
  const words = tokens.slice(from + 1 + skipped), { size, key } = known([program, ...words]), end = from + skipped + size
  // Commands that only look run without a question. This one had something about it, like `cat .env`
  if (Object.hasOwn(LOOKING, program) || /^(?:echo|printf|printenv|find|test|\[)$/.test(program)) return undefined
  // The words of the rule stand there as they are, without a quote or a variable
  if (end > tokens.length || tokens.slice(from, end).some((token) => plain(token) !== token) || [program, ...words.slice(Math.max(0, key - 1), size - 1)].some((token) => token.startsWith("-"))) return undefined
  if (RUNS_OTHERS.has(program) || strays(program, words.map(plain), TESTS.has(program))) return undefined
  if (key === 0 && (WRAPPER.test(program) || words.some((token) => MAY_TAKE_CODE.test(token)) || words.join(" ").split(SEPARATORS).some(isProgram))) return undefined
  return `${tokens.slice(0, end).join(" ")} *`
}

/** `cargo +nightly test` is a `cargo test` */
const toolchain = (program: string, next = ""): number => (/^(?:cargo|rust\w+)$/.test(program) && next.startsWith("+") ? 1 : 0)
const SEPARATORS = /[\s"'=;&|]+/
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/

/** Programs that delete, stop or set up something outside the project, or change what others use */
const NEVER: ReadonlySet<string> = new Set((
  "rm rmdir unlink shred rimraf del del-cli trash trash-put dd truncate kill killall pkill crontab at systemctl service launchctl iptables ufw mount umount " +
  "terraform tofu terragrunt pulumi kubectl oc helm helmfile argocd flux skaffold kustomize nomad aws az gcloud gsutil doctl eksctl flyctl fly heroku vercel netlify firebase wrangler serverless sls sst cdk cf sfdx vault consul ansible ansible-playbook " +
  "apt apt-get dnf yum pacman brew snap psql mysql mongosh redis-cli sqlite3 twine np sudo doas su ssh scp sftp curl wget nc"
).split(" "))
/** `npm run deploy:prod`, `./release.sh`, `docker push` */
const CONSEQUENCES = /(?:^|[:_./-])(?:deploy|flush|fresh|rollback|downgrade|yank|clear|(?:un)?publish|deprecate|release|upload|push|destroy|delete|drop|purge|prune|uninstall|remove|rmi?|kill|reset|wipe|erase)(?:$|[:_./-])/i
/** The same as an option of a command that does something else without it: `docker build --push` */
const AND_THEN = /^--(?:push|publish|deploy|upload)(?:=true)?$|\b(?:push=true|type=registry)\b/
/** They run what they read unless the line names a file or has the code in it, and some do so in any case */
const RUNS_INPUT: ReadonlySet<string> = new Set("python python3 node bun deno ruby perl php lua luajit julia Rscript elixir iex irb swift tsx ts-node jshell scala groovy sh bash zsh dash ksh fish gdb lldb bc make ninja vi vim nvim ex ed".split(" "))
const INPUT = /^(?:-|\/dev\/(?:stdin|fd\/\d+)|\/proc\/[^/]+\/fd\/\d+)$/
const TAKES_VALUE = /^(?:-[WXrICS]|--(?:require|import|(?:experimental-)?loader|input-type|conditions|env-file))$/

/** `echo … | python3`, `make -f - <<< …`: what runs is in what the command is given, and the words are the same for anything */
export function runsInput(tokens: readonly string[]): boolean {
  const start = Math.max(0, tokens.findIndex((token) => !ASSIGNMENT.test(token))), words = tokens.slice(start), from = runnerWords(words), program = kindOf(words[from] ?? ""), rest = words.slice(from + 1).map((token) => plain(token) ?? "")
  if (!RUNS_INPUT.has(program)) return false
  if (/^(?:vi|vim|nvim|ex|ed)$/.test(program) || rest.some((word) => INPUT.test(word) || word === "-f-")) return true
  return !/^(?:make|ninja)$/.test(program) && !rest.some((word, at) => (word.startsWith("-") ? /^(?:-[a-zA-Z]*[cemp]|--(?:eval|print|version|help))/.test(word) : !TAKES_VALUE.test(rest[at - 1] ?? "")))
}

/** They run any number of tasks one after the other, options among them: `./gradlew build -Px=1 publishToMavenLocal` */
const TASKS: ReadonlySet<string> = new Set("make ninja just task rake gradle gradlew mvn mvnw ant nx turbo lerna moon nox tox invoke inv gulp grunt poe sbt lein hatch npm-run-all run-s run-p".split(" "))
const TASK = /(?:^|[:_.-])(?:publish|upload|release|deploy)(?![a-z])/
const PACKAGES = /^(?!audit\b.*\bfix\b|(?:dist-tag|owner|access|hook|token|team|org|profile)\b(?! (?:ls|list|get)\b)|cache\b(?! (?:ls|list|verify|dir|path)\b)|(?:config|c|pkg)\b(?! (?:ls|list|get)\b)|set\b|version \S|login\b|logout\b|adduser\b)/
/** Programs with both kinds of subcommands. What isn't here asks every time */
const HARMLESS_PARTS: Record<string, RegExp> = {
  git: /^(?!(?:push|reset|clean|checkout|switch|restore|rebase|filter-branch|update-ref|gc|config|branch|tag|submodule (?:foreach|deinit)|bisect run|reflog (?:expire|delete|drop|write)|replace|maintenance|send-email|svn dcommit|lfs migrate)\b)/,
  docker: /^(?:build|ps|images|logs|inspect|pull|buildx (?:build|ls|inspect)|compose (?:up|build|logs|ps|pull|config))(?= |$)/, "docker-compose": /^(?:up|build|logs|ps|pull|config)(?= |$)/, podman: /^(?:build|ps|images|logs|inspect|pull)(?= |$)/,
  make: /^(?!.*\binstall)/, ninja: /^(?!.*\binstall)/, cmake: /^(?!.*\binstall)/, go: /^(?!(?:-C \S+ )?(?:install\b|clean\b|env -|mod edit))/,
  npm: PACKAGES, pnpm: PACKAGES, yarn: PACKAGES, bun: PACKAGES, bundle: /^(?!config\b(?! (?:list|get)\b))/,
  gh: /^\S+ (?:view|list|status|diff|checks)(?= |$)/, glab: /^\S+ (?:view|list|status|diff)(?= |$)/,
}
/** Whether it deletes, publishes and so on, by the program and its subcommand */
function isNever(words: readonly string[]): boolean {
  const program = kindOf(words[0] ?? "")
  let from = 1 + toolchain(program, words[1])
  // `git -C x --no-pager push`
  if (program === "git") while (words[from]?.startsWith("-")) from += /^-[cC]$/.test(words[from]!) ? 2 : 1
  return NEVER.has(program) || (Object.hasOwn(HARMLESS_PARTS, program) && !HARMLESS_PARTS[program]!.test(words.slice(from).join(" ")))
}

/**
 * May a yes to this command hold for longer than once? Not for what deletes, publishes or
 * reaches machines: the next `terraform destroy` is another decision, and the button for it is
 * next to the one for `npm test`. Nor for a whole command with a variable in it, which is
 * another one the next time.
 */
export function mayLast(tokens: string[]): boolean {
  const start = tokens.findIndex((token) => !ASSIGNMENT.test(token)), rule = narrowed(tokens)
  // In a rule `*` and `?` are wildcards
  if (start < 0 || /[*?]/.test(rule?.slice(0, -2) ?? tokens.join(" "))) return false
  const command = tokens.slice(start).map((token) => plain(token) ?? token), words = command.slice(runnerWords(command)), program = kindOf(words[0] ?? "")
  if (rule === undefined && !Object.hasOwn(LOOKING, program) && tokens.some((token) => /[$`]/.test(token.replaceAll(/\\.|'[^']*'|\$(?:(?:HOME|PWD|PATH)\b|\{(?:HOME|PWD|PATH)\})/gs, "")))) return false
  if (isNever(words) || words.some((word) => AND_THEN.test(word))) return false
  // Any of the words behind it may be the program: `dotenv -- npm publish`, `cross-env A=1 rm -r x`
  if (RUNS_OTHERS.has(program)) {
    const inner = words.slice(1).join(" ").split(SEPARATORS).filter(Boolean)
    return !inner.some((word, at) => CONSEQUENCES.test(word) || isNever(inner.slice(at)))
  }
  if (TASKS.has(program) && words.some((word) => /^[\w:.-]+$/.test(word) && (CONSEQUENCES.test(word) || TASK.test(word)))) return false
  // `npx supabase db reset`: the word that says so may stand behind those of the rule. Not in
  // `pytest tests/test_delete.py`, where the subcommands are over
  const from = 1 + toolchain(program, words[1]), end = words.findIndex((word, at) => at >= from && !/^[a-z][\w:-]*$/i.test(word))
  return ![...(rule ?? tokens.join(" ")).split(/\s+/), ...words.slice(0, end < 0 ? undefined : end)].some((word) => CONSEQUENCES.test(word))
}
