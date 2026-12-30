/** The first lines of an interactive session: what holds in it that nobody would see otherwise. */
import { relative } from "node:path"
import { configPath, ignoredRules, renewPermissionMode } from "../config/config.ts"
import { resolveShell } from "../env/shell.ts"
import { homePath } from "../fs/workspace.ts"
import { t } from "../i18n/index.ts"
import { discoverInstructions } from "../prompt/instructions.ts"
import { discoverMemories } from "../prompt/memory.ts"
import { checkForUpdate } from "../update/check.ts"
import { VERSION } from "../update/release.ts"
import { compact as compactNumber, windowSize } from "../util/format.ts"
import type { InteractiveDeps } from "./slash.ts"
import { theme } from "./theme.ts"
import { displayWidth, padToWidth } from "./width.ts"

/**
 * If there's a new version, append a line after the banner.
 *
 * ★ Deliberately **not awaited**: the banner is the first thing that should appear at
 *   startup, and this is a network request. By the time it returns the banner is long
 *   drawn, so it's a receipt appended afterwards — a feature that makes every start two
 *   seconds slower just to deliver good news has negative net value.
 *
 * Asks at most once a day (cached in the data directory), and only tells, never installs:
 * when to switch is the user's call. See update/check.ts.
 *
 * ★ This reminder points at `/upgrade`, not `alfa upgrade`: it only appears in an
 *   interactive session, and at that moment this window is what the user has in hand —
 *   ask them to open another terminal to upgrade and most people drop it on the spot. The
 *   command-line name still works; it's in help.
 */
export function noticeUpdate(deps: InteractiveDeps): void {
  void checkForUpdate()
    .then((version) => {
      if (!version) return
      deps.notices.update = version
      deps.receipt(theme.yellow(`  ⌁ ${t.updateAvailable(version, "/upgrade")}`))
    })
    .catch(() => {
      // The update check breaking on its own shouldn't leave any trace on the user's screen
    })
}

export function banner(deps: InteractiveDeps): void {
  const { renderer } = deps
  const column = Math.max(...[t.bannerModel, t.bannerWindow, t.bannerCwd, t.bannerRoot, t.bannerRules].map(displayWidth))
  const label = (text: string) => theme.dim(`  ${padToWidth(text, column)} `)
  const warn = (line: string) => renderer.notice(theme.yellow(`  ${line}`))
  const danger = (line: string) => renderer.notice(theme.red(`  ${line}`))
  renderer.line(theme.bold(`alfa ${VERSION}`))
  renderer.line(label(t.bannerModel) + theme.dim(deps.spec()))
  // How big the window is should be known before starting work: it decides how long this
  // session can go on, and finding out halfway through that it's only 120k is too late
  const snapshot = deps.meter.snapshot
  renderer.line(
    label(t.bannerWindow) + theme.dim(t.bannerWindowValue(windowSize(snapshot.limit), compactNumber(snapshot.budget))),
  )
  renderer.line(label(t.bannerCwd) + theme.dim(homePath(deps.cwd)))
  if (deps.root !== deps.cwd) renderer.line(label(t.bannerRoot) + theme.dim(homePath(deps.root)))
  renderer.line(label(t.bannerRules) + rulesLine(deps))
  // Falling back to PowerShell / cmd is an **invisible input**: it decides what syntax the
  // model should write and whether every command gets asked about separately, and if not a
  // word of it is on screen, the user just thinks "it's being chatty today"
  const shell = resolveShell()
  if (!shell.posix) warn(t.bannerShellFallback(shell.label))
  // MCP servers defined in the project but not yet approved must be announced at startup —
  // they don't start by default, and if something "configured but not in effect" gets not
  // a word on screen, the user just assumes the config is wrong and goes to edit a file
  // that's perfectly fine
  const waiting = deps.mcpStatuses().filter((one) => one.state === "needs-approval").length
  if (waiting > 0) warn(t.mcpBanner(waiting))
  // ★ Same rule, harder version: a server definition that **can't be read** doesn't even
  //   rank as "not approved" — it never made the list at all. Say nothing on screen and
  //   the user sees "I clearly configured it, yet it's not there" — while `/mcp` would
  //   reply "no MCP servers configured", pushing them to edit a file that's fine.
  const broken = deps.mcpProblems().length
  if (broken > 0) warn(t.mcpBannerProblems(broken))
  // ★ Third time for the same rule: this folder's AGENTS.md is **not in effect**, and
  //   that's the kind of thing a user spends half an hour suspecting they got the format
  //   wrong over. Stored things can be forgotten, what's written on screen can't
  const trustState = deps.trust.state()
  if (trustState !== "trusted") {
    const line = trustState === "checking" ? t.trustBannerChecking : trustState === "concerns" ? t.trustBannerConcerns : t.trustBanner
    if (trustState === "concerns") danger(line)
    else warn(line)
  }
  // ★ The same rule at its strongest: the classifier switch is saved, and with it off auto
  //   runs everything unscored. Shown in every mode, since Shift-Tab is one key from auto
  if (!deps.models.classifierEnabled()) danger(t.classifierOffBanner)
  if (deps.gate.permissionMode === "bypass") danger(t.bypassBanner)
  if (renewPermissionMode()) warn(t.modeRenewed)
  const ignored = ignoredRules([deps.root, deps.cwd])
  if (ignored) warn(t.ignoredRules(homePath(ignored), homePath(configPath())))
  // Remembered allows must be announced at startup. They make some tool calls **stop
  // asking you**, which is exactly "invisible automation" — who approved it last time, and
  // what, is forgotten within a week
  // ★ Same rule, same reason: agentflow is **persisted** too. Someone who doesn't remember
  //   turning it on sees "why did it suddenly dispatch sixteen people", and those sixteen
  //   cost money
  const flow = deps.agentflow()
  if (flow !== false) warn(t.agentflowBanner(flow, deps.flowTotal()))
  const remembered = deps.gate.listApproved().length
  if (remembered > 0) {
    renderer.line(theme.dim(`  ${t.bannerRemembered(remembered)} · /permission`))
  }
  deps.sayEarly()
  renderer.line("")
}

/**
 * The most instruction files the banner names. Beyond that, just a count — this line gets
 * a glance
 */
const RULES_SHOWN = 2

/**
 * "Which conventions this session starts work with".
 *
 * ── Why it's worth a line ──
 * AGENTS.md is an **invisible input**: it goes into the system prompt and changes every
 * reply, yet not a word of it is on screen. With two repos open at once, questions like
 * "why is it suddenly asking me to indent with tabs" can only be answered by this line.
 *
 * ── Even more important to say when there are none ──
 * Left empty, "this project has no instruction file yet" and "it does, it just didn't
 * tell you" look exactly the same. And the former can be fixed on the spot, so this is
 * the only "here's something you can do" on the whole banner.
 */
function rulesLine(deps: InteractiveDeps): string {
  const files = discoverInstructions({ cwd: deps.cwd, root: deps.root, closedBy: deps.gate.closedBy }).filter((file) => file.closedBy === undefined)
  const names = files.slice(0, RULES_SHOWN).map((file) => shortPath(file.path, deps.root))
  if (files.length > RULES_SHOWN) names.push(t.rulesMore(files.length - RULES_SHOWN))
  // Notes and instruction files are two halves of the same thing (see prompt/memory.ts),
  // so they're reported on the same line. The model writes them itself, which is all the
  // more reason to let the user know how many are riding along with every reply
  const memos = discoverMemories(deps.root, undefined, undefined, deps.gate.closedBy).memos.length
  if (memos > 0) names.push(t.rulesMemos(memos))
  const body = names.length === 0 ? t.rulesNone : names.join(", ")
  // Only check whether the project's own one exists. The global one (in ~/.config) comes
  // with every repo and can't answer "how does this repo work" — let it suppress the hint
  // and the hint never appears
  const project = files.some((file) => file.scope === "project")
  return theme.dim(project ? body : `${body} ${t.rulesInitHint}`)
}

/**
 * Inside the workspace, write relative paths; outside, fold home into `~`. One banner line
 * can't hold an absolute path
 */
function shortPath(path: string, root: string): string {
  const rel = relative(root, path)
  return rel.length > 0 && !rel.startsWith("..") ? rel : homePath(path)
}
