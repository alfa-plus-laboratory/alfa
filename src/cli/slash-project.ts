/** Slash commands about this folder: what runs without a question, and what the project itself brings along. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { loadConfig } from "../config/config.ts"
import { trustSummary } from "../host/trust.ts"
import { t, uiText } from "../i18n/index.ts"
import { forgetApprovals } from "../permission/approvals.ts"
import { modeInfo, MODES, normalizeMode } from "../permission/mode.ts"
import { AGENTS_FILE, initPrompt, initScaffold } from "../prompt/init.ts"
import { twoColumns } from "./help.ts"
import type { InteractiveDeps } from "./slash.ts"
import { terminalText } from "./terminal-text.ts"
import { theme } from "./theme.ts"

/**
 * `/permission [mode|forget]`.
 *
 * With no argument, report the current state and list the options — a command whose
 * arguments you can only guess might as well not exist. The current state **includes the
 * remembered allows**: together with the mode they decide "will this call ask you", and
 * a rule that's stored but can't be looked up is the same thing as an invisible
 * automatic allow.
 */
export async function permissionCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  if (arg === "forget") {
    forgetCommand(deps)
    return
  }
  if (arg.length === 0) {
    const current = deps.gate.permissionMode
    // The list marks it, unless it is one that the list leaves out
    const lines = MODES.includes(current) ? [] : [theme.dim("  ") + t.currentMode(theme.bold(current), modeInfo(current).hint)]
    lines.push(twoColumns(MODES.map((mode): [string, string] => [(mode === current ? theme.green("● ") : "  ") + theme.bold(mode), modeInfo(mode).hint]), process.stdout.columns ?? 80))
    lines.push(...ownRuleLines(deps), ...rememberedLines(deps))
    lines.push(theme.dim(`  ${t.modeHowTo}`))
    deps.reply(lines.join("\n"))
    return
  }
  const mode = normalizeMode(arg)
  if (!mode) {
    deps.reply(theme.red(`  ${t.unknownMode(arg, [...MODES, "forget"].join(", "))}`))
    return
  }
  await deps.setMode(mode)
  deps.reply(theme.dim("  ") + t.currentMode(theme.bold(mode), modeInfo(mode).hint) + (mode === "bypass" && loadConfig().permission !== "bypass" ? `\n${theme.red(`  ${t.bypassOnce}`)}` : ""))
}

/** The rules of the configuration and of a host, in the order they are decided */
function ownRuleLines(deps: InteractiveDeps): string[] {
  const rules = deps.gate.listRules()
  if (rules.length === 0) return []
  const lines = (["deny", "ask", "allow"] as const).flatMap((action) => rules.filter((rule) => rule.action === action).map((rule) => theme.cyan("  · ") + theme.dim(action.padEnd(6)) + terminalText(rule.text)))
  return ["", theme.dim("  ") + t.ownRulesTitle(rules.length), ...lines.slice(0, RULES_LISTED), ...(lines.length > RULES_LISTED ? [theme.dim(`    ${t.rememberedMore(lines.length - RULES_LISTED)}`)] : [])]
}

/** And of one's own rules, which are looked through for a typing mistake */
const RULES_LISTED = 40

/** List at most this many remembered allows. Beyond that, go look at the json */
const REMEMBERED_SHOWN = 8

function rememberedLines(deps: InteractiveDeps): string[] {
  const rules = deps.gate.listApproved()
  if (rules.length === 0) return []
  const out = ["", theme.dim("  ") + t.rememberedTitle(rules.length)]
  for (const rule of rules.slice(0, REMEMBERED_SHOWN)) {
    out.push(theme.cyan("  · ") + theme.dim(rule.permission.padEnd(6)) + rule.pattern)
  }
  if (rules.length > REMEMBERED_SHOWN) out.push(theme.dim(`    ${t.rememberedMore(rules.length - REMEMBERED_SHOWN)}`))
  out.push(theme.dim(`  ${t.rememberedHowTo}`))
  return out
}

/**
 * `/permission forget`: clear all allows remembered for this workspace.
 *
 * Memory and disk are cleared together. Clear only one side and: memory only → they come
 * back at the next start; disk only → they stay in effect for this session while the user
 * thinks they've been revoked.
 */
function forgetCommand(deps: InteractiveDeps): void {
  const count = deps.gate.forgetApproved()
  forgetApprovals(deps.root)
  deps.reply(theme.dim("  ") + (count === 0 ? t.forgotNothing : t.forgotApprovals(count)))
}

/**
 * `/check [on|off]`: the automatic check before wrapping up.
 *
 * No argument = **run it once right now**, not print "it's on". Nine times out of ten
 * this command is typed when "I want to know whether it's red right now", and only
 * actually running it can answer that.
 *
 * This manual run's result isn't fed back to the model: the user wanted to take a look
 * themselves, not direct it to go fix things — if they want it fixed, one sentence does
 * it, and that sentence is the real instruction.
 */
export async function checkCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  if (arg === "on" || arg === "off") {
    const on = arg === "on"
    deps.check.setEnabled(on)
    const command = deps.check.command()
    if (on && !command) {
      deps.reply(theme.dim(`  ${t.checkNone}`))
      return
    }
    deps.reply(theme.dim(`  ${on ? t.checkOnNow(command ?? "") : t.checkOffNow}`))
    return
  }
  if (arg.length > 0) {
    deps.reply(theme.dim(`  ${t.unknownThink(arg)}`))
    return
  }

  const command = deps.check.command()
  if (!command) {
    deps.reply(theme.dim(`  ${t.checkNone}`))
    return
  }
  if (!deps.check.enabled()) {
    deps.reply(theme.dim(`  ${t.checkOffNow}`))
    return
  }

  // Running it may take several seconds. The busy indicator must light up, or the UI
  // looks dead
  deps.setBusy(true)
  deps.reply(theme.dim(`  ${t.checkRunning(command)}`))
  try {
    await deps.check.run()
  } finally {
    deps.setBusy(false)
  }
}

/**
 * `/init`: so that from the next session on, this project doesn't have to be learned
 * from scratch again.
 *
 * See the long comment in prompt/init.ts. This only handles three things: create the
 * folder on the spot, say what was created, then expand the other half into a prompt and
 * hand it back to the host (see SlashOutcome).
 *
 * ── Carry on even if the folder can't be created ──
 * The folder only gets a README here; AGENTS.md is what this command is really after.
 * Blocking the whole thing over a read-only mount would let a minor failure wreck the
 * main success.
 *
 * ── `/init 重点看后端` ("focus on the backend") ──
 * Whatever follows is carried into the prompt as-is. It's what users instinctively try
 * the first time they use this command, and "unknown command" is the least reasonable
 * answer in that position.
 */
export function initCommand(note: string, host: InitHost): string {
  const scaffold = initScaffold(host.root)
  if (scaffold.created.length > 0) host.receipt(theme.dim(`  + ${t.initCreated(scaffold.created.join(", "))}`))
  if (scaffold.failed) host.receipt(theme.yellow(`  ⌁ ${t.initScaffoldFailed(scaffold.failed)}`))
  host.reply(theme.dim(`  ${t.initWriting}`))
  return initPrompt({
    root: host.root,
    existing: existsSync(join(host.root, AGENTS_FILE)),
    ...(note.length > 0 ? { note } : {}),
  })
}

/**
 * The three things `/init` needs. A narrow interface rather than taking InteractiveDeps,
 * so that `--prompt "/init"` works too — on that path InteractiveDeps hasn't been
 * assembled yet.
 */
interface InitHost {
  root: string
  receipt(line: string): void
  reply(text: string): void
}

/**
 * Recognize a slash command in a `--prompt` run.
 *
 * Only `/init`, and this isn't "support one now, add more later" — in one-shot mode,
 * `/think`, `/permission` and the like all change things for the **next session**, which
 * in a process that exits right after running amounts to doing nothing. `/init` is
 * different: it changes the disk, which persists after exit.
 */
export function expandOneShot(text: string, host: InitHost): string {
  if (text === "/init" || text.startsWith("/init ")) return initCommand(text.slice("/init".length).trim(), host)
  return text
}

const originName = (origin: string) => origin === "project" ? uiText("from this project", "此项目", "このプロジェクト") : uiText("yours", "个人", "個人")

export function skillsCommand(deps: InteractiveDeps): void {
  const set = deps.skillSet()
  const lines: string[] = []

  if (set.skills.length === 0) {
    lines.push(theme.dim(`  ${t.skillsEmpty}`))
  } else {
    lines.push(theme.dim(`  ${t.skillsCount(set.skills.length)}`))
    // What alfa brings along is about alfa, and its descriptions are written for the model
    const own = set.skills.filter((one) => one.origin === "builtin")
    if (own.length > 0) lines.push(`  ${uiText("part of alfa: ", "alfa 自带：", "alfa に付属：")}${theme.dim(own.map((one) => one.name).join(", "))}`)
    for (const one of set.skills) {
      if (one.origin === "builtin") continue
      lines.push(`  ${theme.bold(one.name)} ${theme.dim(originName(one.origin))}`)
      lines.push(`      ${theme.dim(one.description)}`)
    }
  }

  if (set.library.length > 0) {
    lines.push("", theme.dim(`  ${t.skillsShelf(set.library.length)}`))
    for (const one of set.library) {
      lines.push(`  ${theme.dim(one.name)} ${theme.dim(one.description)}`)
    }
  }

  if (set.problems.length > 0) {
    lines.push("", theme.yellow(`  ${t.skillsProblems(set.problems.length)}`))
    for (const one of set.problems) lines.push(`      ${theme.dim(one.source)} — ${theme.yellow(one.why)}`)
  }
  deps.reply(lines.join("\n"))
}

/**
 * `/mcp` — see which servers this session has connected, and approve the ones coming from
 * the project.
 *
 * ── Why approval is a command, not a box that pops up at startup ──
 * A startup popup gets dismissed with eyes closed: at that moment the user is thinking "I
 * want to get to work", not "I want to audit a process list someone else wrote". Yet the
 * risk here can only be judged by looking carefully — a project's `.alfa/mcp.json` can
 * specify **commands to run**, so cloning an unfamiliar repo adds one more execution
 * path. So the default is **not to start them**; the banner says how many are waiting,
 * and `/mcp` lays them out, command lines included, for the user to see.
 */
export async function mcpCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  const words = arg.split(/\s+/).filter((one) => one.length > 0)

  if (words[0] === "reconnect" && words.length > 1) {
    const name = words.slice(1).join(" ")
    if (await deps.mcpReconnect(name)) deps.reply(theme.green(`  ${t.mcpReconnected(name)}`))
    else deps.reply(theme.red(`  ${deps.mcpStatuses().some((one) => one.name === name && one.state === "failed") ? t.mcpNotReconnected(name) : t.mcpNotThere(name)}`))
    return
  }
  if (words[0] === "trust" || words[0] === "allow") {
    const name = words.slice(1).join(" ")
    if (name.length === 0) {
      deps.reply(theme.dim(`  ${t.mcpUsage}`))
      return
    }
    if (!deps.mcpApprove(name)) {
      deps.reply(theme.red(`  ${t.mcpUnknown(name)}`))
      return
    }
    deps.reply(theme.green(`  ${t.mcpApproved(name)}`))
    return
  }

  if (words.length > 0) {
    deps.reply(theme.dim(`  ${t.mcpUsage}`))
    return
  }

  // Asked now, not remembered: "ready" has to be true at the moment somebody reads it
  const statuses = await deps.mcpCheck()
  const shelf = deps.mcpShelf()
  const problems = deps.mcpProblems()
  /**
   * ★ The malformed entries. **They need saying even more than "none configured" does.**
   *
   * These unreadable definitions originally never showed a single word: loadMcpConfig
   * deliberately doesn't throw (a bad config shouldn't stop the program from starting),
   * and then the caller took problems and threw them away. So someone missing a comma in
   * `.alfa/mcp.json` got this from `/mcp`: "no MCP servers configured — add them under
   * "mcp" in config.json" — a line pointing them somewhere else. They edited the file that
   * was fine, while the one actually broken was never even mentioned.
   */
  const problemLines = problems.map(
    (one) => `  ${theme.yellow("●")} ${theme.bold(one.name ?? "?")} ${theme.dim(one.source)}\n      ${theme.yellow(one.why)}`,
  )

  if (statuses.length === 0) {
    const empty = problems.length > 0 ? [...problemLines] : [theme.dim(`  ${t.mcpEmpty}`)]
    // Not a single server connected, but something on the shelf: exactly the occasion
    // most worth a word — the user has most likely switched projects and forgot this one
    // needs a `use`
    if (shelf.length > 0) empty.push(theme.dim(`  ${t.mcpShelf(shelf.length, shelf.join(", "))}`))
    deps.reply(empty.join("\n"))
    return
  }

  const lines = statuses.map((one) => {
    const mark =
      one.state === "ready"
        ? theme.green("●")
        : one.state === "failed"
          ? theme.red("●")
          : one.state === "needs-approval"
            ? theme.yellow("●")
            : theme.dim("○")
    const head = `  ${mark} ${theme.bold(one.name)} ${theme.dim(originName(one.origin))}`
    const unknown = one.unknownTools ? `\n      ${theme.yellow(t.mcpUnknownTools(terminalText(one.unknownTools.join(", "))))}` : ""
    if (one.state === "ready") return `${head}  ${theme.dim(t.mcpTools(one.tools))}${unknown}`
    if (one.state === "failed") return `${head}\n      ${theme.red(terminalText(one.why ?? "failed"))}${one.tools > 0 ? `\n      ${theme.dim(t.mcpAgain)}` : ""}`
    if (one.state === "needs-approval") return `${head}\n      ${theme.yellow(t.mcpPending(one.source))}${one.shown ? `\n      ${theme.dim(terminalText(one.shown))}` : ""}`
    if (one.state === "connecting") return `${head}  ${theme.dim(t.mcpConnecting)}`
    return `${head}  ${theme.dim(t.mcpOff)}`
  })
  if (problemLines.length > 0) lines.push(...problemLines)
  if (shelf.length > 0) lines.push("", theme.dim(`  ${t.mcpShelf(shelf.length, shelf.join(", "))}`))
  const pending = statuses.filter((one) => one.state === "needs-approval").length
  if (pending > 0) lines.push("", theme.dim(`  ${t.mcpUsage}`))
  deps.reply(lines.join("\n"))
}

/**
 * `/trust [on | off | check]`.
 *
 * ── Why this command must exist ──
 * The "take a look first" path is **one-off**: once the check has run, it's settled. But
 * people's judgment of a repo changes — yesterday it was cloned just to look around,
 * today they're starting to commit to it. Without this command, the only way to change
 * one's mind is to hand-edit a key in config.json they most likely don't know exists.
 *
 * ★ `off` takes effect on the spot: the very next request has a system prompt without
 *   those files (see holds() in host/session-prompt.ts). Not "next start" — a
 *   safety switch that needs a restart to take effect isn't protecting you yet at the
 *   moment you press it.
 */
export async function trustCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  const summary = trustSummary(deps.root, deps.trust.state(), deps.trust.at())

  if (arg.length === 0) {
    const lines = [theme.dim("  ") + summary]
    // When untrusted, also spell out "what this means". A bare state word doesn't let
    // the user judge whether they should change it
    if (deps.trust.state() === "concerns") {
      lines.push(theme.red(`  ${t.trustConcernAction}`))
      const detail = deps.trust.concern()
      if (detail) lines.push(theme.red(detail))
    } else if (deps.trust.state() !== "trusted") lines.push(theme.dim(`  ${t.trustNowUntrusted}`))
    lines.push(theme.dim(`  ${t.trustUsage}`))
    deps.reply(lines.join("\n"))
    return
  }

  if (arg === "on") {
    deps.trust.set("trusted")
    deps.receipt(theme.green(`  ✓ ${t.trustNowTrusted}`))
    return
  }
  if (arg === "off") {
    deps.trust.set("untrusted")
    deps.receipt(theme.yellow(`  ! ${t.trustNowUntrusted}`))
    return
  }
  if (arg === "check") {
    const why = await deps.trust.check()
    if (why) deps.reply(theme.yellow(`  ${why}`))
    else deps.reply(theme.dim(`  ${t.trustChecking}`))
    return
  }

  deps.reply(theme.red(`  ${t.unknownThink(arg)}`) + theme.dim(`\n  ${t.trustUsage}`))
}
