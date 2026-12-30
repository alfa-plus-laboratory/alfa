/** Replacing the program from inside a session, and the progress lines `alfa upgrade` shares. */
import { t } from "../i18n/index.ts"
import { upgrade, type UpgradeEvent } from "../update/upgrade.ts"
import type { InteractiveDeps } from "./slash.ts"
import { theme } from "./theme.ts"

/**
 * `/upgrade [check|force]`: replace this binary without leaving the session.
 *
 * ── Why it deserves an entry point inside the session too ──
 * "A new version is out" shows up on the startup banner (see noticeUpdate), and at that
 * moment this window is all the user has in hand. Ask them to open another terminal to
 * upgrade, abandoning the session they're halfway through, and most people drop it on
 * the spot — so the reminder repeats every day and the version doesn't move for a month.
 *
 * ── Two levels ──
 *   /upgrade         install if there's a new version; if already latest, just say so
 *                    (`/upgrade check` is accepted as the same thing — see inside)
 *   /upgrade force   re-download and reinstall even if already latest (the only self-rescue
 *                    when the install is broken)
 *
 * `--force` / `-f` are accepted too: that's how the command line spells it, and "the same
 * thing needs two spellings in two places" is pure memory burden.
 *
 * ── No restart after switching ──
 * What gets replaced is the file on disk; the running process is still the old one (on
 * POSIX it holds the inode). So this command **doesn't end the session** — getting kicked
 * out mid-conversation is far worse than using the new version a few minutes later. The
 * cost is that the receipt must spell out "takes effect after restart", or the user will
 * assume the new features are there right away.
 */
export async function upgradeCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  const word = arg.trim().replace(/^--?/, "").toLowerCase()
  const force = word === "force" || word === "f"
  // `check` is still accepted, but it **is** /upgrade.
  //
  // It was once "check without installing": wanting to know whether there's a new
  // version isn't wanting to switch now. But that path split something that was really a
  // single action into two entry points — the user types check out of habit, gets
  // "already latest", and then has to type it again without an argument to actually
  // upgrade. And "check" is the first step of upgrading anyway: run it with no argument,
  // and if it's already latest it likewise just tells you so and installs nothing
  if (word.length > 0 && !force && word !== "check") {
    deps.reply(theme.red(`  ${t.upgradeUnknown(arg.trim())}`) + theme.dim(`\n  ${t.upgradeUsage}`))
    return
  }

  // ── Actually downloading and installing ──
  const progress = quarters()
  deps.reply(theme.dim(`  ${t.upgradeChecking}`))

  deps.setBusy(true)
  let outcome
  try {
    outcome = await upgrade({
      force,
      onProgress: (event) => {
        const line = upgradeLine(event) ?? progress(event)
        if (line) deps.reply(theme.dim(`  ${line}`))
      },
    })
  } finally {
    deps.setBusy(false)
  }

  // "alfa on this machine was replaced once" must leave a
  // trace in the conversation — same rule as permission receipts (the approval box closes
  // and leaves one line; see confirm in cli/confirm.ts)
  switch (outcome.status) {
    case "current":
      deps.reply(theme.dim(`  ${t.upgradeCurrent(outcome.version)}`))
      return
    case "updated": {
      deps.receipt(theme.green(`  ✓ ${t.upgradeDone(outcome.from, outcome.to)}`))
      deps.reply(theme.dim(`    ${outcome.path}`))
      return
    }
    case "blocked": {
      // "Couldn't even ask" and "something broke" are two different messages: the former
      // isn't a failure, it's "this can't be answered right now". Report it as a failure
      // and the user goes hunting for an error that doesn't exist (see reason in
      // update/upgrade.ts)
      const line = outcome.reason === "unreachable" ? t.upgradeUnreachable : t.upgradeFailed(outcome.why)
      deps.receipt(theme.red(`  ✗ ${line}`))
      return
    }
  }
}

/**
 * Turn one progress step into a line of text.
 *
 * The wording belongs to the UI, not to update/upgrade.ts — it's the same upgrade code,
 * but on the command-line path the interface language hasn't been resolved yet (always
 * the English catalog), while on the in-session path the user may have the Chinese UI on.
 * Events are emitted there and words translated here, so the two paths don't end up one
 * in Chinese and one in English.
 */
export function upgradeLine(event: UpgradeEvent): string | undefined {
  switch (event.phase) {
    case "checking":
      return t.upgradeChecking
    case "downloading":
      return t.upgradeDownloading(event.tag, event.asset)
    case "verifying":
      return t.upgradeVerifying
    case "installing":
      return t.upgradeInstalling
    // On the line-by-line output path there's no progress bar to draw, and writing a line
    // every 120ms floods the screen. Leave it to quarters() to report at a few marks
    case "progress":
      return undefined
  }
}

/**
 * Download progress without an overlay: one line per quarter.
 *
 * You can't draw a progress bar in line-by-line output, but **reporting nothing at all**
 * brings back the problem the user complained about ("if I don't look closely I can't
 * even tell it's downloading"). Four marks is the amount that shows it's moving without
 * flooding the screen. If the total size isn't available, report nothing — a number with
 * no denominator means nothing.
 */
export function quarters(): (event: UpgradeEvent) => string | undefined {
  let reported = 0
  return (event) => {
    if (event.phase !== "progress" || !event.total) return undefined
    const step = Math.floor((event.received / event.total) * 4)
    if (step <= reported || step > 4) return undefined
    reported = step
    return `${step * 25}%`
  }
}
