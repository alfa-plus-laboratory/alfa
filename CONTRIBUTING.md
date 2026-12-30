# Contributing to alfa

Thanks for helping. This page is the short path in: how to build and check a change,
where the reasons live, and the traps that don't announce themselves.

## Build and check

alfa runs on **Bun ≥ 1.5**, not Node. Text imports, `--compile` and `bun:test` all depend on
Bun. The exact version, for CI and for the runtime inside a release, is `packageManager` in
`package.json`.

```sh
bun install
bun run dev          # run alfa from source
bun run typecheck    # tsc --noEmit
bun test             # about three minutes; run single files while you work
bun run build        # single-file binary at bin/alfa-bin
bun script/smoke-binary.ts bin/alfa-bin   # run that binary against a local model server
```

`script/build.ts` is the only place with build flags. It compiles ahead of time (AOT) for the
machine it runs on; `--target linux-arm64` for another platform, or `ALFA_AOT=0`, builds a
bytecode binary instead. AOT stops at type errors, and `eval` or replacing built-in methods
behaves differently there, so run the smoke test after touching the build, extensions or
start-up. The suite runs the source and won't notice.

A release builds each platform on its own GitHub runner (`.github/workflows/binaries.yml`).
Before tagging after a change to the workflows, run `release` by hand from the Actions tab: it
does everything except publishing.

The suite works in a temporary home (`test/setup.ts`). A script of your own that starts alfa
doesn't: give it `XDG_DATA_HOME` and `XDG_CONFIG_HOME`, or it uses your real sessions.

Run `typecheck` and `test` before opening a pull request. There is no linter; please
don't add one in the same change. CI also runs these on macOS, and on Linux it runs a few
grep-based architecture guards (`.github/workflows/ci.yml` explains each one). Tests that need
ripgrep, zsh or a bubblewrap that works skip themselves where one is missing. The Linux runner
has all three.

## Where the reasons are

The reasons live in the code. Every file opens with a comment on *why* it is the way it
is, what was tried and failed, and what breaks if it's removed. Read that comment before
you change the file. When you change logic, check that the comment above it is still
true, and write the reason for your own change there too. Comments that only restate the
code are unwanted. [AGENTS.md](AGENTS.md) lists the other conventions that are reversed
in this repository; read it once.

## Traps that fail silently

- `src/tool/**` must not import `ai` / `@ai-sdk/*`, and `src/prompt/**` must not depend
  on `src/cli/**`.
- The tool list must stay sorted (`src/tool/registry.ts`). It is the earliest prompt-cache
  prefix, so if the order jitters, every request misses the cache.
- The system prompt and the tool list are built once per session and never change in it, or
  the cache is lost. What changes is told by a note (`src/prompt/session-note.ts`).
- A new tool must be registered in `src/tool/builtin.ts`. A new built-in skill needs a
  line in `src/prompt/builtin-skills.ts` and in the list in `test/skills.test.ts`. Miss
  either step and it simply doesn't exist.
- Text the user reads goes through the catalogs in `src/i18n/` or `uiText(en, zh, ja)`,
  never a bare string. Text the model reads (tool descriptions, errors) is English.

## Where changes land

What a session does belongs in `src/host/` (nothing there may import from `src/cli/`),
how the terminal shows it in `src/cli/`. `src/host/session.ts` and `src/cli/main.ts`
only wire the parts together; each part has a file beside them (`session-*.ts`). Put new
logic in its own module and keep the edits in those two to the wiring.

## Tests

A test title says what the test guards. Put the reason above any assertion that looks
odd. Several tests assert exact sentences in prompts and tool descriptions, and what they
guard is the removal of that sentence. If one fails after you deleted a sentence, the
test is doing its job.

## Commits and pull requests

Commit messages are in English and start with `feat:`, `fix:`, `docs:`, `test:`,
`refactor:` or `release:`.
The subject says what changed and why. A change users will notice also gets a line in
[CHANGELOG.md](CHANGELOG.md).

Security problems go through [SECURITY.md](SECURITY.md), not public issues.

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
