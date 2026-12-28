/**
 * `alfa auth`, `alfa upgrade` and `alfa uninstall`. They come before any configuration is
 * read: somebody with a broken one must still be able to repair, replace or remove alfa.
 */
import { homedir } from "node:os"
import { parseArgs } from "node:util"
import { loadConfig } from "../config/config.ts"
import { setInterfaceLanguage, t } from "../i18n/index.ts"
import { VERSION } from "../update/release.ts"
import { upgrade } from "../update/upgrade.ts"
import { compact as compactNumber } from "../util/format.ts"
import { authCommand, authUsage } from "./auth.ts"
import { quarters, upgradeLine } from "./slash-upgrade.ts"
import { setColorEnabled, theme } from "./theme.ts"
import { findProjectDirsCommand, performUninstall, runningFromSource, uninstallScope } from "./uninstall.ts"

/**
 * `alfa upgrade [--force]`.
 *
 * The output is deliberately verbose: it's modifying an executable on the user's machine,
 * and every step should be visible — which version was found, which file was downloaded,
 * whether it was verified, where it finally landed. A self-update that only says "done"
 * leaves nothing to investigate when something goes wrong.
 *
 * `/upgrade` inside a session is another entry point to the same thing (see
 * upgradeCommand).
 */
export async function upgradeSubcommand(argv: string[]): Promise<number> {
  const force = argv.includes("--force") || argv.includes("-f")
  const out = process.stdout
  out.write(theme.dim(`  current ${VERSION}\n`))

  const progress = quarters()
  const outcome = await upgrade({
    force,
    onProgress: (event) => {
      const line = upgradeLine(event) ?? progress(event)
      if (line) out.write(theme.dim(`  ${line}\n`))
    },
  })

  switch (outcome.status) {
    case "current":
      out.write(theme.green(`  ✓ ${t.upgradeCurrent(outcome.version)}\n`))
      return 0
    case "updated":
      out.write(theme.green(`  ✓ ${outcome.from} → ${outcome.to}\n`))
      out.write(theme.dim(`    ${outcome.path}\n`))
      return 0
    case "blocked":
      process.stderr.write(theme.red(`  ✗ ${outcome.why}\n`))
      return 1
  }
}

/**
 * `alfa uninstall [confirm]` — remove alfa from this machine completely, binary included.
 *
 * The two-step flow is exactly like `/reset`: without confirm it only lists. For why it's
 * retyping a command rather than y/N, see the cli/reset.ts file header — a y/N prompt
 * doesn't give the chance for "wait, there's stuff in there I don't want to lose".
 *
 * This **doesn't run into the sessions.db WAL problem**: this path never opened the
 * store at all (it's split off before any session assembly), so deleting directly is
 * clean. The in-session path can't do that, which is one of the reasons there's no
 * `/uninstall`.
 */
export async function uninstallSubcommand(argv: string[]): Promise<number> {
  const confirmed = argv.includes("confirm")
  const out = process.stdout
  const scope = uninstallScope(process.cwd())

  if (scope.targets.length === 0) {
    out.write(theme.dim(`  ${t.uninstallNothing}\n`))
    return 0
  }

  if (!confirmed) {
    out.write(theme.bold(`  ${t.uninstallTitle}\n`))
    for (const target of scope.targets) {
      out.write(`    ${theme.bold(target.path)}  ${theme.dim(`${compactNumber(target.bytes)}B`)}\n`)
      out.write(theme.dim(`      ${target.what}\n`))
    }
    // The three weightiest lines each stand on their own, not mixed into the table above —
    // a table gets skimmed, these need to be read
    if (scope.targets.some((target) => target.hasCredentials)) out.write(theme.yellow(`  ! ${t.resetHasKeys}\n`))
    out.write(theme.yellow(`  ! ${t.resetSessions}\n`))
    if (runningFromSource()) out.write(theme.yellow(`  ! ${t.uninstallFromSource}\n`))
    out.write("\n")
    // .alfa/ dirs scattered across repos: give the command, don't scan on their behalf. See
    // item 1 in the cli/uninstall.ts header comment
    out.write(theme.dim(`  ${t.uninstallProjectDirs}\n`))
    out.write(theme.dim(`    ${findProjectDirsCommand(homedir())}\n`))
    if (scope.binaryDir) out.write(theme.dim(`  ${t.uninstallPathNote(scope.binaryDir)}\n`))
    out.write("\n")
    out.write(theme.bold(`  ${t.uninstallConfirm("alfa uninstall confirm")}\n`))
    return 0
  }

  const result = performUninstall(scope.targets)
  for (const path of result.removed) out.write(theme.dim(`  removed ${path}\n`))
  for (const failure of result.failed) {
    process.stderr.write(theme.red(`  ✗ ${t.uninstallFailed(failure.path, failure.why)}\n`))
  }
  if (result.parked) out.write(theme.yellow(`  ! ${t.uninstallParked(result.parked)}\n`))
  out.write(theme.green(`  ✓ ${t.uninstallDone}\n`))
  return result.failed.length > 0 ? 1 : 0
}

export async function authSubcommand(argv: string[]): Promise<number> {
  // Auth runs before normal startup, but it is still a user-facing screen. Read only the
  // language preference here; a broken config must not make credential repair impossible.
  try { setInterfaceLanguage(loadConfig().language?.interface ?? "auto") }
  catch { setInterfaceLanguage("auto") }
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        provider: { type: "string" },
        type: { type: "string" },
        "base-url": { type: "string" },
        model: { type: "string" },
        // Same as above: must be declared explicitly; parseArgs doesn't understand
        // --no-verify's negation semantics
        "no-verify": { type: "boolean", default: false },
        "no-key": { type: "boolean", default: false },
        "no-color": { type: "boolean", default: false },
      },
      allowPositionals: true,
    })
  } catch (error) {
    process.stderr.write(theme.red(`${(error as Error).message}\n\n`) + authUsage() + "\n")
    return 2
  }
  const values = parsed.values
  if (values["no-color"] === true) setColorEnabled(false)
  return authCommand(parsed.positionals, {
    ...(values.provider ? { provider: values.provider } : {}),
    ...(values.type ? { type: values.type } : {}),
    ...(values["base-url"] ? { baseURL: values["base-url"] } : {}),
    ...(values.model ? { model: values.model } : {}),
    noKey: values["no-key"] === true,
    verify: values["no-verify"] !== true,
  })
}
