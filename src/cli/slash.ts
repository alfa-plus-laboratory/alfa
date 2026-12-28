/**
 * The slash commands: what each one does, and which run while a turn is going on.
 *
 * Their names, arguments and help lines are in commands.ts. main.ts builds the deps and
 * hands a line to slashCommand.
 */
import { renderCacheOverview } from "./debugger.ts"
import { redact } from "../util/redact.ts"
import { commands } from "./commands.ts"
import { type Choice } from "./form.ts"
import { bwrapBlocked, sandboxBackend, sandboxStatus } from "../security/sandbox.ts"
import { sandboxMessage } from "./sandbox-message.ts"
import { existsSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { upgrade, type UpgradeEvent } from "../update/upgrade.ts"
import { resetScope, type ResetTarget } from "./reset.ts"
import {
  FLOW_WINDOW,
  FLOW_WINDOW_MAX,
  FLOW_WINDOW_MIN,
  isFlowWindow,
  MAX_AGENT_JOBS,
} from "../agent/flow.ts"
import { loadConfig, rememberLanguage } from "../config/config.ts"
import {
  isLanguageChoice,
  LANGUAGE_CHOICES,
  languageLabel,
  setInterfaceLanguage,
  t,
  uiText,
} from "../i18n/index.ts"
import { isReasoningEffort, type ReasoningEffort } from "../llm/types.ts"
import { clearSession, compactSession, resumeSession, type SwitchResult } from "../host/actions.ts"
import { skillTurn } from "../host/skill-command.ts"
import { SessionInUseError, type HostSession, type TurnInput } from "../host/types.ts"
import { trustSummary } from "../host/trust.ts"
import { AGENTS_FILE, initPrompt, initScaffold } from "../prompt/init.ts"
import { forgetApprovals } from "../permission/approvals.ts"
import { modeInfo, MODES, normalizeMode } from "../permission/mode.ts"
import { type SessionInfo } from "../session/store.ts"
import type { ToolPart } from "../session/schema.ts"
import { killAll as killAllJobs } from "../tool/bash/jobs.ts"
import { type ApprovalDraft } from "./confirm.ts"
import { renderContextReport, renderCacheMetrics } from "./context.ts"
import { LiveRegion } from "./live.ts"
import { compact as compactNumber, windowSize } from "../util/format.ts"
import { Renderer, toolDetails } from "./render.ts"
import { replay } from "./replay.ts"
import { rewindCommand } from "./rewind.ts"
import { relativeTime } from "./sessions.ts"
import { Activity } from "./activity.ts"
import { displayWidth, padToWidth, wrapHanging } from "./width.ts"
import { terminalText } from "./terminal-text.ts"
import { theme } from "./theme.ts"

/** What the slash commands and the screens work on: the session, and this terminal */
export interface InteractiveDeps extends HostSession {
  setApprovalDraft(value: ApprovalDraft): void
  modal<T>(fn: () => Promise<T>): Promise<T>
  renderer: Renderer
  region: LiveRegion
  /**
   * The UI's busy indicator, for what isn't a turn but takes as long: compaction, a check,
   * an upgrade. The keyboard still takes input, but new messages queue rather than land in a
   * history that's being folded.
   */
  setBusy(busy: boolean): void
  /** What the session had to say before there was a banner. Called once, under it */
  sayEarly(): void
  onBusy(handler: (busy: boolean) => void): void
  ui: {
    preview(label: string, text: string): void
    clearPreview(): void
  }
  /** The main agent's phase, turn clock and writing speed (cli/activity.ts) */
  activity: Activity
  /** Facts found once at startup that only the tips read */
  notices: { update?: string; staleSessions: number }
  onResize(handler: () => void): void
  /**
   * `/reset` chose the directories to delete. **Only registers them** — the actual deletion
   * runs after cleanup (see the star in shutdown()). After registering, the caller is
   * responsible for exiting
   */
  reset(targets: ResetTarget[]): void
  /** A line of record on its own, also while a slash command runs. See reply */
  receipt(line: string): void
  /**
   * Where slash-command replies are written: the scrollback, via renderer.line — hung
   * under the command's echo while asCommand is running one.
   */
  reply(text: string): void
  /**
   * Run a slash command whose echo has just been printed; every reply until it settles
   * goes under that echo. Only the interactive shell uses it: the pipe path keeps bare
   * lines, since whatever reads that stdout has no use for the elbow.
   */
  asCommand<T>(run: () => Promise<T>): Promise<T>
  /** Run this before the shutdown a signal starts: the input box restores the terminal */
  onSignal(before: () => void): void
  /**
   * The user asked for `--continue`. Kept separate from continued: asked for but none here
   * must be called out
   */
  wantContinue: boolean
  /** `--resume`: after assembly, first ask which session to resume */
  askResume: boolean
  /**
   * Resume through the host's available interaction. boxed() swaps in the picker drawn in
   * the live area; a pipe has no picker, so it resumes the newest other session directly.
   */
  openResume(): void
  /**
   * Open the settings screen. **Only boxed() can build it** (it needs arrow keys) —
   * undefined in pipes, where commands are still typed one by one (see settingCommand).
   */
  openDebugger?(): Promise<void>
  /** Let the user pick from a list in the live area; undefined = they backed out. Only boxed() has it */
  choose?(label: string, choices: Choice[], initial?: string): Promise<string | undefined>
  /** Put text into the input box, unless something is being written there */
  draft?(text: string): void
  openSettings?(page?: string): Promise<void>
}

/**
 * Where a slash command goes after it runs.
 *
 *   true    — stop here, don't send it to the model
 *   false   — not a command at all; send it as-is as a message
 *   string  — the command **expanded into a prompt**; send that (`/init`)
 *   object  — what was typed is the message, and the model gets something along with it (a
 *             skill, see host/skill-command.ts)
 *
 * The third was added later. It exists because half of what `/init` does only the model
 * can do (reading through the repo), while the command itself has no runTurn — forcing a
 * turn to run here would mean writing the busy indicator and the queued next
 * message all over again in each host. Return a piece of text and all of that stays on
 * the host's usual path.
 */
export type SlashOutcome = boolean | string | Pick<TurnInput, "text" | "context">

/**
 * Slash commands that can be **executed on the spot** even while a turn is running.
 *
 * ── Why this table exists ──
 * Running other slash commands mid-turn pulls the ground out from under it: `/clear`
 * swaps the session, `/compact` folds history, `/resume` switches to another session —
 * while the running turn rereads history from the store on every step. So they still
 * queue (see onSubmitBusy in cli/main.ts).
 *
 * ★ But these **only change a let**, and every one of those lets is read live: the
 *   permission mode is asked on every call, the interface language only affects the next
 *   frame, and what the model has to know goes to it as a note before its next step. The only
 *   consequence of queueing them is "I flipped the switch, and it won't listen until
 *   it's done with this" — and `/agentflow` is exactly the one users want to press while
 *   **watching it grind away on its own**.
 *
 * ⚠ Before adding anything, ask: does this command touch session history, the model, or
 *   the running turn? An ordinary setting that touches any of them can't go in this table;
 *   /access and /ssh, which revoke access, are the exception — they explicitly interrupt
 *   work. That's how `/model` is kept out — the model is fixed at the start of the turn
 *   (see input.model in runner.start), and swapping it midway would have the rest of the
 *   turn's steps carry on with thinking blocks half of which belong to another provider.
 */
const LIVE_COMMANDS = ["/ssh", "/jobs", "/agents", "/access", "/detail",  "/agentflow", "/think", "/effort", "/permission", "/language"]

export function isLiveCommand(text: string): boolean {
  const name = text.trim().split(/\s+/)[0] ?? ""
  return LIVE_COMMANDS.includes(name.toLowerCase())
}

/**
 * Slash commands. For the return value see SlashOutcome.
 * Deliberately kept few — each one added is another chance for "the user thought it was
 * a message".
 *
 * ── Why async ──
 * Most commands are a synchronous one-line reply, but `/compact` dispatches an agent to
 * read the whole session, which takes tens of seconds. Have the caller await it, and
 * messages queued behind it **dutifully wait for it to finish** — fire-and-forget, and a
 * new message the user sends halfway through compaction gets folded in behind a summary
 * that doesn't contain it, then vanishes into thin air.
 */
export async function slashCommand(
  raw: string,
  deps: InteractiveDeps,
  exit: () => void,
): Promise<SlashOutcome> {
  // ★ Match on the text with leading/trailing whitespace stripped. A command is a line on
  //   its own, and a trailing space shouldn't decide whether it's a command — completion
  //   leaves exactly one after filling in a command name (see bareHint in
  //   cli/commands.ts), and hand-typed `/help ` shows up everywhere. Without the trim none
  //   of them would match, and they'd be sent to the model as a message
  const text = raw.trim()
  if (await deps.extensions.command(text)) return true
  // The ones with arguments can't go through the exact-match switch below
  const arg = (name: string) => text.slice(name.length).trim()
  if (/^\/(jobs|agents)(\s|$)/.test(text)) {
    const [name, id, action] = text.split(/\s+/)
    try {
      if (name === "/agents" && id === "kill") {
        const killed = await deps.killAgents()
        deps.reply(killed.length > 0
          ? uiText(`Stopped ${killed.join(", ")}. They keep their conversations; the main agent can message them again.`, `已停止 ${killed.join("、")}。对话保留，主代理仍可发消息唤醒。`, `${killed.join("、")} を停止しました。会話は保持され、メインエージェントはメッセージで再開できます。`)
          : uiText("No subagents are working.", "没有正在工作的子代理。", "作業中のサブエージェントはありません。"))
      } else if (name === "/agents" && id && action === "suspend") {
        deps.reply(await deps.suspendAgent(id))
      } else if (id) deps.reply(await deps.jobOutput(id, action === "kill"))
      else deps.reply((name === "/agents" ? deps.agents() : deps.jobs()).map(j => `${j.id} · ${statusName(j.status)}${j.setup?.model ? ` · ${j.setup.model}` : ""} · ${j.command}`).join("\n") || (name === "/agents"
        ? uiText("No subagents yet.", "还没有子代理。", "サブエージェントはまだありません。")
        : uiText("Nothing is running in the background.", "没有在后台运行的命令。", "バックグラウンドで動くコマンドはありません。")))
    } catch (error) { deps.reply(describe(error)) }
    return true
  }

  if (text === "/ssh" || text.startsWith("/ssh ")) {
    const value = arg("/ssh")
    const revoke = /^revoke (\S+)$/.exec(value)
    if (revoke) {
      deps.sshAccess.revoke(revoke[1] === "all" ? undefined : revoke[1])
      deps.interrupt()
      deps.stopAgents()
      deps.reply(uiText("SSH host authorization revoked; active calls are being cancelled.", "已撤销 SSH 主机授权，正在取消活动调用。", "SSH ホストの許可を取り消しました。実行中の呼び出しを中止しています。"))
    } else if (!value) deps.reply(uiText(
      `SSH hosts authorized for this conversation: ${deps.sshAccess.list().join(", ") || "(none)"}\n/ssh revoke HOST|all`,
      `本次会话已授权的 SSH 主机：${deps.sshAccess.list().join("、") || "（无）"}\n/ssh revoke HOST|all`,
      `このセッションで許可済みの SSH ホスト：${deps.sshAccess.list().join("、") || "（なし）"}\n/ssh revoke HOST|all`,
    ))
    else deps.reply(uiText("Usage: /ssh or /ssh revoke HOST|all", "用法：/ssh 或 /ssh revoke HOST|all", "使用方法：/ssh または /ssh revoke HOST|all"))
    return true
  }
  if (text === "/access" || text.startsWith("/access ")) {
    const match = /^\/access (add|revoke) (?:(read|write) (session|persistent) )?(.+)$/.exec(text)
    try {
      if (match?.[1] === "add" && match[2] && match[3]) {
        const grant = deps.access.add(resolve(deps.cwd, match[4]!), match[2] as "read" | "write", match[3] === "persistent")
        deps.reply(uiText(
          `Granted ${grant.mode} directory: ${grant.path} (${match[3]})`,
          `已授权${grant.mode === "read" ? "读取" : "写入"}目录：${grant.path}（${match[3] === "persistent" ? "长期" : "本次会话"}）`,
          `${grant.mode === "read" ? "読み取り" : "書き込み"}ディレクトリを許可しました：${grant.path}（${match[3] === "persistent" ? "永続" : "このセッション"}）`,
        ))
      } else if (match?.[1] === "revoke") {
        deps.interrupt()
        deps.stopAgents()
        await killAllJobs()
        deps.access.revoke(match[4] === "all" ? undefined : resolve(deps.cwd, match[4]!))
        deps.reply(uiText("Access revoked; running jobs stopped.", "已撤销路径授权，并停止正在运行的任务。", "パスの許可を取り消し、実行中のタスクを停止しました。"))
      } else {
        const grants = deps.access.list().map(g => uiText(
          `${g.mode} ${g.directory ? "directory" : "file"} ${g.path} (${g.persistent ? "persistent" : "session"})`,
          `${g.mode === "read" ? "读取" : "写入"} ${g.directory ? "目录" : "文件"} ${g.path}（${g.persistent ? "长期" : "本次会话"}）`,
          `${g.mode === "read" ? "読み取り" : "書き込み"} ${g.directory ? "ディレクトリ" : "ファイル"} ${g.path}（${g.persistent ? "永続" : "このセッション"}）`,
        )).join("\n")
        const status = sandboxStatus(deps.access), sandbox = status === "off" ? uiText("off", "关", "オフ") : status
        deps.reply(uiText(
          `Workspace: ${deps.access.root}\nOS sandbox: ${sandbox}\n${grants}\n/access add read|write session|persistent <folder>\n/access revoke <path>|all`,
          `工作区：${deps.access.root}\n系统沙盒：${sandbox}\n${grants}\n/access add read|write session|persistent <目录>\n/access revoke <路径>|all`,
          `ワークスペース：${deps.access.root}\nOS サンドボックス：${sandbox}\n${grants}\n/access add read|write session|persistent <フォルダー>\n/access revoke <パス>|all`,
        ))
      }
    } catch (error) { deps.reply(describe(error)) }
    return true
  }
  if (text === "/detail" || text.startsWith("/detail ")) {
    const records = deps.store.listAll(deps.session.id).flatMap(m => m.parts).filter((p): p is ToolPart => p.type === "tool")
    const query = arg("/detail")
    const selected = query ? records.filter(p => p.callID === query || p.tool === query) : records.slice(-1)
    deps.reply(selected.map(p => toolDetails(p, deps.root)).join("\n") || uiText("No tool records yet.", "暂无工具记录。", "ツールの記録はまだありません。"))
    return true
  }

  if (text === "/permission" || text.startsWith("/permission ")) {
    await permissionCommand(arg("/permission"), deps)
    return true
  }
  if (text === "/sandbox" || text.startsWith("/sandbox ")) {
    const value = text.slice(8).trim()
    if (value && value !== "on" && value !== "off") { deps.reply(uiText("Usage: /sandbox on|off", "用法：/sandbox on|off", "使用方法：/sandbox on|off")); return true }
    if (value) await deps.setSandbox(value === "on")
    deps.reply(sandboxMessage({ preference: deps.access.sandboxEnabled, active: deps.access.sandboxActive, backend: sandboxBackend(), blocked: bwrapBlocked() }))
    return true
  }
  if (text === "/setting" || text === "/settings" || text === "/config") {
    await settingCommand(deps)
    return true
  }
  if (text === "/think" || text.startsWith("/think ")) {
    thinkCommand(arg("/think"), deps)
    return true
  }
  if (text === "/effort" || text.startsWith("/effort ")) {
    effortCommand(arg("/effort"), deps)
    return true
  }
  if (text === "/agentflow" || text.startsWith("/agentflow ")) {
    agentflowCommand(arg("/agentflow"), deps)
    return true
  }
  if (text === "/mcp" || text.startsWith("/mcp ")) {
    await mcpCommand(arg("/mcp"), deps)
    return true
  }
  if (text === "/rewind" || text.startsWith("/rewind ")) {
    await rewindCommand(arg("/rewind"), deps, deps)
    return true
  }
  if (text === "/trust" || text.startsWith("/trust ")) {
    await trustCommand(arg("/trust"), deps)
    return true
  }
  if (text === "/language" || text.startsWith("/language ")) {
    languageCommand(arg("/language"), deps)
    return true
  }
  if (text === "/model" || text.startsWith("/model ")) {
    await modelCommand(arg("/model"), deps)
    return true
  }
  if (text === "/models" || text.startsWith("/models ")) {
    await modelCommand(arg("/models"), deps)
    return true
  }
  if (text === "/history-clean" || text.startsWith("/history-clean ")) {
    cleanHistoryCommand(arg("/history-clean"), deps)
    return true
  }
  // The old name. Not listed in completion (see aliases in cli/commands.ts), but if it can
  // be typed it must be recognized — answer a deleting command with "unknown command" and
  // the user's next step is guessing what it's called now
  if (text === "/clean-history" || text.startsWith("/clean-history ")) {
    cleanHistoryCommand(arg("/clean-history"), deps)
    return true
  }
  if (text === "/reset" || text.startsWith("/reset ")) {
    resetCommand(arg("/reset"), deps, exit)
    return true
  }
  if (text === "/compact" || text.startsWith("/compact ")) {
    await compactCommand(arg("/compact"), deps)
    return true
  }
  if (text === "/check" || text.startsWith("/check ")) {
    await checkCommand(arg("/check"), deps)
    return true
  }
  if (text === "/upgrade" || text.startsWith("/upgrade ")) {
    await upgradeCommand(arg("/upgrade"), deps)
    return true
  }
  // The only one that expands into a prompt: the folder is created here, AGENTS.md is
  // left to the model
  if (text === "/init" || text.startsWith("/init ")) return initCommand(arg("/init"), deps)
  switch (text) {
    case "/exit":
    case "/quit":
      exit()
      return true
    case "/resume":
      resumeCommand(deps)
      return true
    case "/help":
      deps.reply(helpText(process.stdout.columns ?? 80))
      return true
    case "/skills":
      skillsCommand(deps)
      return true
    case "/cache-hit":
      deps.reply(renderCacheMetrics(deps.diagnostics()))
      return true
    case "/debugger":
      if (deps.openDebugger) await deps.openDebugger()
      else deps.reply(renderCacheOverview(deps.diagnostics()))
      return true
    case "/context":
    case "/content":
      contextCommand(deps)
      return true
    case "/clear":
      clearCommand(deps)
      return true
    default:
      return (await skillTurn(deps.skillSet(), text)) ?? false
  }
}

/** What to send for an item once its text has been through slashCommand. undefined = nothing */
export function expanded(item: TurnInput, outcome: SlashOutcome): TurnInput | undefined {
  if (outcome === true) return undefined
  return outcome === false ? item : { ...item, ...(typeof outcome === "string" ? { text: outcome } : outcome) }
}

/**
 * `/clear`: start a new session.
 *
 * Clearing only the screen left the model in the old conversation. Switch sessions instead. The old one **loses not a single word** — it still sits
 * in `/resume`, ready to be picked up any time. That's also the precondition for safely
 * changing this command's semantics: the cost is one extra `/resume`, not lost data.
 *
 * ── Why start a new one rather than empty the current one ──
 * Emptying means DELETEing a whole session's messages. And "I pressed clear to change the
 * subject" and "I pressed clear to destroy the last half hour" are two entirely different
 * things; nobody has ever asked for the latter.
 */
function clearCommand(deps: InteractiveDeps): void {
  const { stoppedAgents } = clearSession(deps)
  // ★ Reset the renderer first: it may be holding a half line of markdown the previous
  //   session never closed, and that would land in the new session's transcript
  deps.renderer.reset()
  deps.renderer.resetPlan()
  deps.settleContext()
  // Nothing else on screen changes — the old session's lines stay in the scrollback above
  // — so this line is the **only** evidence that the keypress did anything
  deps.reply(theme.dim(`  ${t.cleared}`))
  // Also say how many were stopped. Otherwise the ones the user sent out just never
  // report back, with no word why
  if (stoppedAgents > 0) deps.reply(theme.dim(`  ${t.agentsStopped(stoppedAgents)}`))
}

/**
 * `/think [on|off]`: toggle extended thinking, **remembered in config**.
 *
 * No argument means toggle — it's a two-state switch, and nobody uses a switch that makes
 * you remember "what's the argument called" every time. It's persisted because it isn't
 * a one-off choice: people who want to see how the model thinks want it every turn, and
 * `--thinking` would have to be retyped at every start.
 *
 * Effective next turn, no restart: it's read live every turn (see runTurn).
 */
function thinkCommand(arg: string, deps: InteractiveDeps): void {
  let next: boolean
  if (arg.length === 0) next = !(deps.thinking() ?? deps.models.thinksUnasked())
  else if (arg === "on") next = true
  else if (arg === "off") next = false
  else {
    deps.reply(theme.red(`  ${t.unknownThink(arg)}`) + theme.dim(`\n  ${t.thinkingUsage}`))
    return
  }
  deps.setThinking(next)
  const line = theme.dim("  ") + theme.bold(next ? t.thinkingOn : t.thinkingOff)
  const hint = next && !deps.models.supportsThinking() ? theme.yellow(`  ${t.modelNoThinking(deps.spec())}`) : theme.dim(`  ${next ? t.thinkingHint : t.thinkingRemembered}`)
  deps.reply(`${line}\n${hint}`)
}

/**
 * `/effort [none|low|medium|high|xhigh|max|default]`: how hard the model thinks, **remembered
 * in config**.
 *
 * No argument shows the current level instead of cycling: with five levels, a bare
 * command that silently moves to the next one would leave the user counting presses.
 * `default` is spelled out rather than being "no argument" for the same reason — it's a
 * choice (stop sending the field), not a query.
 *
 * It is one level for the whole session and its subagents; each adapter rounds it to
 * what the current model takes (see providers/*.ts), so switching `/model` never turns
 * a remembered level into a 400.
 */
function effortCommand(arg: string, deps: InteractiveDeps): void {
  const show = (level: ReasoningEffort | undefined) => level ?? t.effortProviderDefault
  if (arg.length === 0) {
    deps.reply(theme.dim("  ") + theme.bold(t.effortNow(show(deps.effort()))) + theme.dim(`\n  ${t.effortUsage}`))
    return
  }
  if (arg !== "default" && !isReasoningEffort(arg)) {
    deps.reply(theme.red(`  ${t.unknownEffort(arg)}`) + theme.dim(`\n  ${t.effortUsage}`))
    return
  }
  const next = arg === "default" ? undefined : arg
  deps.setEffort(next)
  const line = theme.dim("  ") + theme.bold(t.effortNow(show(next)))
  deps.reply(`${line}\n${theme.dim(`  ${next ? t.effortHint : t.effortDefaultHint}`)}\n${theme.dim(`  ${t.effortRemembered}`)}`)
}

/**
 * `/agentflow [on|off|N]`: let it dispatch many subagents at once, arranged into a
 * pipeline. **Remembered in config**.
 *
 * Turning it on changes three things: the concurrency window (4 → N), the total cap
 * (8 → 24), and an extra section in system about how to split up work (see
 * prompt/agentflow.ts). `task`'s `after` parameter is **there either way** —
 * orchestration shouldn't hinge on a display switch; the switch only tunes the scale.
 *
 * ── Why confirm mode only gets a warning, not a block ──
 * A dozen-odd subagents will line up a dozen-odd approval boxes in front of the user,
 * which is genuinely unpleasant. But the permission mode is something they set
 * explicitly, and changing it for them takes away a security decision — far worse than
 * unpleasant. Say it clearly, then do as they said.
 */
function agentflowCommand(arg: string, deps: InteractiveDeps): void {
  const current = deps.agentflow()
  let next: number | false
  if (arg.length === 0) next = current === false ? FLOW_WINDOW : false
  else if (arg === "on") next = current === false ? FLOW_WINDOW : current
  else if (arg === "off") next = false
  else {
    const width = Number(arg)
    if (!isFlowWindow(width)) {
      deps.reply(
        theme.red(`  ${t.agentflowBadWidth(arg, FLOW_WINDOW_MIN, FLOW_WINDOW_MAX)}`) +
          theme.dim(`\n  ${t.agentflowUsage(FLOW_WINDOW_MIN, FLOW_WINDOW_MAX)}`),
      )
      return
    }
    next = width
  }

  deps.setAgentflow(next)
  const head = theme.dim("  ") + theme.bold(next === false ? t.agentflowOff : t.agentflowOn(next, deps.flowTotal()))
  const hint = theme.dim(`  ${next === false ? t.agentflowOffHint(MAX_AGENT_JOBS) : t.agentflowHint}`)
  // ★ The warning must come **when it's turned on**, not when the tenth box pops up
  const warn =
    next !== false && deps.gate.permissionMode === "confirm"
      ? `\n${theme.yellow(`  ⚠ ${t.agentflowConfirmWarning}`)}`
      : ""
  deps.reply(`${head}\n${hint}${warn}`)
}

/**
 * How old `/history-clean` clears when no day count is given. One week — see
 * cleanHistoryCommand
 */
export const CLEAN_HISTORY_DAYS = 7

/**
 * Max lines in the directory list. Beyond that, just a count — the table is for spotting
 * "which project takes the space", not a ledger
 */
const CLEAN_DIR_LINES = 5

/**
 * `/history-clean [days] [confirm]`: delete old sessions sitting on this machine.
 *
 * ── Why this exists ──
 * Sessions **only ever accumulate**: one per start, another per `/clear`, and `/resume`
 * lists only the latest 50. After half a year, most of what sits in the store is stuff
 * nobody will ever open again, full text and all — code, paths, diffs. Undeletable
 * history is both an ever-growing chunk of disk and an unmanaged trail.
 *
 * ── Two steps, same reason as `/reset` ──
 * Without confirm it only **lists** what would be deleted: how many sessions, how many
 * messages, when the oldest one was, which directories they're spread across. This list
 * is the only chance to notice "wait, there's stuff in there I still want" before
 * pressing it. So `confirm` still **isn't a completion candidate** (see cli/commands.ts).
 *
 * ── The session in hand is never touched ──
 * Resume a three-week-old session and then tidy up while you're at it, and what gets
 * cleared is the very ground you're standing on. So the current session (along with the
 * subagents it dispatched) is kept unconditionally, guaranteed on the store side (see
 * staleHistory).
 */
function cleanHistoryCommand(arg: string, deps: InteractiveDeps): void {
  const words = arg.split(/\s+/).filter(Boolean)
  const confirmed = words.includes("confirm")
  const rest = words.filter((word) => word !== "confirm")
  const days = rest.length === 0 ? CLEAN_HISTORY_DAYS : Number(rest[0])
  if (rest.length > 1 || !Number.isFinite(days) || days < 0) {
    deps.reply(theme.red(`  ${t.cleanBadDays(rest.join(" "))}`) + theme.dim(`\n  ${t.cleanUsage}`))
    return
  }

  const now = Date.now()
  const sweep = deps.store.staleHistory(now - days * 86_400_000, [deps.session.id])
  if (sweep.ids.length === 0) {
    deps.reply(theme.dim(`  ${t.cleanNothing(days)}`))
    return
  }

  if (!confirmed) {
    const lines = [theme.bold(`  ${t.cleanTitle(days)}`)]
    lines.push(`    ${theme.bold(t.cleanCounts(sweep.sessions, sweep.messages))}`)
    if (sweep.agents > 0) lines.push(theme.dim(`    ${t.cleanAgents(sweep.agents)}`))
    if (sweep.oldest !== undefined && sweep.newest !== undefined) {
      lines.push(
        theme.dim(`    ${t.cleanRange(relativeTime(sweep.oldest, now), relativeTime(sweep.newest, now))}`),
      )
    }
    // Which directory takes the space. **Aligned by display width** — paths may contain
    // Chinese, and counting characters would skew the column
    const shown = sweep.directories.slice(0, CLEAN_DIR_LINES)
    const pad = Math.max(0, ...shown.map((entry) => displayWidth(entry.directory)))
    for (const entry of shown) {
      lines.push(theme.dim(`    ${padToWidth(entry.directory, pad)}  ${entry.sessions}`))
    }
    if (sweep.directories.length > shown.length) {
      lines.push(theme.dim(`    ${t.cleanMoreDirs(sweep.directories.length - shown.length)}`))
    }
    // The two weightiest lines each stand on their own, not mixed into the table above —
    // a table gets skimmed, these two need to be read
    lines.push(theme.yellow(`  ! ${t.cleanWarn}`))
    lines.push(theme.dim(`  ${t.cleanKeeps}`))
    lines.push("")
    lines.push(theme.bold(`  ${t.cleanConfirm(`/history-clean ${days === CLEAN_HISTORY_DAYS ? "" : `${days} `}confirm`)}`))
    deps.reply(lines.join("\n"))
    return
  }

  const was = fileBytes(deps.store.file)
  deps.store.deleteSessions(sweep.ids)
  deps.checkpoints.forget(sweep.ids)
  // After deleting we must VACUUM, or the file won't shrink by a single byte (see
  // store.vacuum). Failing to get the exclusive lock isn't a failure — the data is already
  // deleted; the file just couldn't be shrunk this time
  const blocked = deps.store.vacuum()
  const freed = was - fileBytes(deps.store.file)
  const done = [theme.dim(`  ${t.cleanDone(sweep.sessions + sweep.agents, sweep.messages)}`)]
  if (blocked !== undefined) done.push(theme.dim(`  ${t.cleanNotShrunk}`))
  else if (freed > 0) done.push(theme.dim(`  ${t.cleanFreed(`${compactNumber(freed)}B`)}`))
  deps.reply(done.join("\n"))
}

/**
 * How much disk the store takes.
 *
 * ★ **Count all three files together**: the store runs in WAL mode, and the few hundred KB
 *   just deleted are most likely still in `sessions.db-wal`; count only the main file and
 *   it reports "freed 0" — while `du` clearly shows half gone. Unreadable counts as 0: the
 *   number is only used to report "how much was freed", not worth aborting cleanup over.
 */
function fileBytes(path: string): number {
  let total = 0
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += statSync(path + suffix).size
    } catch {
      // Not having this file is perfectly normal (no WAL, or just checkpointed)
    }
  }
  return total
}

/**
 * `/reset [all] confirm`: delete everything belonging to alfa on this machine.
 *
 * ── Two steps, not one ──
 * Without confirm it only **lists** what would be deleted: which directories, how big,
 * what's in them. This list is the only chance to notice "wait, there's stuff in there I
 * don't want to lose" before pressing it — a y/N prompt can't give that chance, because
 * it doesn't spell out what's being deleted.
 *
 * ── confirm must be typed out in full ──
 * So it **isn't a completion candidate** (see cli/commands.ts): this command's only
 * safety boundary is "typing it out takes a few seconds", and a confirmation tab can fill
 * in is no confirmation at all.
 *
 * ── Exit after deleting ──
 * The process holds a resolved model and an open sessions.db. With the files gone but
 * those still around, the program enters a state that "looks normal but operates on
 * nonexistent things at every step". The actual deletion happens after cleanup (see
 * shutdown), otherwise SQLite would write the database file back when closing.
 */
function resetCommand(arg: string, deps: InteractiveDeps, exit: () => void): void {
  const words = arg.split(/\s+/).filter(Boolean)
  const all = words.includes("all")
  const confirmed = words.includes("confirm")

  const scope = resetScope(deps.root)
  const targets = all ? [...scope.global, ...scope.project] : scope.global
  if (targets.length === 0) {
    deps.reply(theme.dim(`  ${t.resetNothing}`))
    return
  }

  if (!confirmed) {
    const lines = [theme.bold(`  ${t.resetTitle}`)]
    for (const target of targets) {
      lines.push(`    ${theme.bold(target.path)}  ${theme.dim(`${compactNumber(target.bytes)}B`)}`)
      lines.push(theme.dim(`      ${target.what}`))
    }
    // The two weightiest lines each stand on their own, not mixed into the table above —
    // a table gets skimmed, these two need to be read
    if (targets.some((target) => target.hasCredentials)) lines.push(theme.yellow(`  ! ${t.resetHasKeys}`))
    lines.push(theme.yellow(`  ! ${t.resetSessions}`))
    // The project directory is **not deleted by default**, but we must say it's there —
    // otherwise after a "complete reset" the model still remembers last round's notes, and
    // the user has no idea where they came from
    if (!all && scope.project.length > 0) {
      lines.push(theme.dim(`  ${t.resetProjectNote(scope.project[0]!.path)}`))
    }
    lines.push("")
    lines.push(theme.bold(`  ${t.resetConfirm(`/reset ${all ? "all " : ""}confirm`)}`))
    deps.reply(lines.join("\n"))
    return
  }

  deps.reset(targets)
  deps.reply(theme.dim(`  ${t.resetExiting}`))
  exit()
}

/**
 * `/setting`: lay out all settings on one screen.
 *
 * ── Why this command does almost nothing itself ──
 * That screen needs arrow keys and a cell that accepts characters, and pipes have none of
 * that. So this only **decides whether that screen exists**: if so, open it;
 * if not, fall back to the way out it always had — slash commands one by one. The
 * fallback lists the command names because this person has just proven they can't
 * remember them (otherwise they wouldn't have typed this one).
 */
async function settingCommand(deps: InteractiveDeps): Promise<void> {
  if (deps.openSettings) {
    await deps.openSettings()
    return
  }
  deps.reply(theme.dim(`  ${t.settingNoScreen}`))
}

/**
 * `/model [provider/model]`: see which one is in use, or switch on the spot.
 *
 * ── Why switching models doesn't clear history ──
 * What changes is "who answers next", not "start over". The whole conversation is carried
 * over as-is — the most common moment for this command is precisely "the cheap one is
 * stuck, switch to a strong one and keep going", and at that point history is the entire
 * value. Anyone who really wants to start over has `/clear`.
 *
 * The only thing that can't be carried over is **thinking blocks**: they're signed and
 * only the original vendor accepts them, so switching provider means dropping them
 * (agent/to-model-messages.ts has long been doing this, comparing providerID+modelID one
 * by one). So the receipt must say so — otherwise all the user notices is "after the
 * switch it seems to have forgotten what it was just thinking".
 *
 * ── Why list the candidates when there's no argument ──
 * Same reason as `/permission`: a command whose arguments you can only guess might as
 * well not exist. And it's worse here — the argument is a model name nobody can remember.
 */
async function modelCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  const snapshot = deps.meter.snapshot
  const window = t.modelWindow(windowSize(snapshot.limit), compactNumber(snapshot.budget))

  if (arg.length === 0) {
    const current = deps.spec()
    // ★ If that screen exists, open it straight on the **model page**. Bare `/model` has
    //   always been this command's most common use, and today its answer is "here's a
    //   list, now please type one of its lines back by hand" — nobody can remember those
    //   model names, and completion means retyping the command too. Picking one with the
    //   arrow keys and pressing enter is how this should have worked all along
    if (deps.openSettings) {
      await deps.openSettings("model")
      return
    }
    const lines = [theme.dim("  ") + t.modelCurrent(theme.bold(current)) + theme.dim(` · ${window}`)]
    const choices = deps.models.choices()
    if (choices.length === 0) lines.push(theme.dim(`  ${t.modelNoChoices}`))
    else {
      lines.push(theme.dim(`  ${t.modelChoicesTitle}`))
      for (const spec of choices) {
        // The current one stays in the list too, just marked — with "where you are"
        // removed from the list, the reader has to go through it first to know whether
        // they're on it
        lines.push(spec === current ? theme.green("  ● ") + theme.bold(spec) : `    ${theme.dim(spec)}`)
      }
    }
    lines.push(theme.dim(`  ${t.modelUsage}`))
    deps.reply(lines.join("\n"))
    return
  }

  if (arg === deps.spec()) {
    deps.reply(theme.dim(`  ${t.modelAlready(arg)}`))
    return
  }

  const failure = await deps.models.switch(arg)
  if (failure) {
    deps.reply(theme.red(`  ${failure}`) + theme.dim(`\n  ${t.modelUsage}`))
    return
  }

  // ★ Read the window live: the one above is from **before the switch**. Going from 200k
  //   to 30k, a receipt showing the old window is telling a lie on the spot, and this line
  //   is exactly what the user uses to judge "how much longer can we go"
  const after = deps.meter.snapshot
  const lines = [
    theme.dim("  ") +
      theme.bold(t.modelSwitched(arg)) +
      theme.dim(` · ${t.modelWindow(windowSize(after.limit), compactNumber(after.budget))}`),
    theme.dim(`  ${t.modelKeepsHistory}`),
  ]
  // Switching to a model that doesn't support it while /think is on: from then on that
  // switch silently does nothing
  if (deps.thinking() && !deps.models.supportsThinking()) {
    lines.push(theme.yellow(`  ${t.modelNoThinking(arg)}`))
  }
  const blocked = deps.models.rememberBlockedBy()
  lines.push(blocked ? theme.yellow(`  ${t.modelEnvWins(blocked)}`) : theme.dim(`  ${t.modelRemembered}`))
  deps.reply(lines.join("\n"))
  // ★ Going from 200k to 30k, a session that had plenty of room a moment ago may no longer
  //   fit on the spot. This must be said **before** the next turn — find out it's over the
  //   limit only after sending, and all the user has left is an error
  deps.settleContext()
}

/** From the command table itself, so that a new command can't be missing here */
export function helpText(columns: number): string {
  return twoColumns([...t.helpKeys, ["", ""], ...commands().map((one): [string, string] => [one.name, one.hint])], columns)
}

/** Five columns are the elbow and the indent that commandLines puts in front */
function twoColumns(rows: Array<[string, string]>, columns: number): string {
  const name = Math.max(...rows.map(([key]) => displayWidth(key))) + 2
  return rows.map(([key, text]) => {
    const [first = "", ...rest] = wrapHanging(text, Math.max(8, columns - name - 5))
    return ["  " + padToWidth(key, name) + theme.dim(first), ...rest.map((line) => " ".repeat(name + 2) + theme.dim(line))].join("\n").trimEnd()
  }).join("\n")
}

/**
 * `/permission [mode|forget]`.
 *
 * With no argument, report the current state and list the options — a command whose
 * arguments you can only guess might as well not exist. The current state **includes the
 * remembered allows**: together with the mode they decide "will this call ask you", and
 * a rule that's stored but can't be looked up is the same thing as an invisible
 * automatic allow.
 */
async function permissionCommand(arg: string, deps: InteractiveDeps): Promise<void> {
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
 * `/resume`: switch to another session and carry on.
 *
 * Only responsible for "is there anything to pick" and "bring up the UI". Which session
 * to pick is asked by the host, and switching over is done by restore() — keeping these
 * three apart is what lets `--resume` (at startup) and `/resume` (once running) take the
 * same path.
 */
export function resumeCommand(deps: InteractiveDeps): void {
  if (sessionChoices(deps).length === 0) {
    deps.reply(theme.dim(`  ${t.resumeEmpty}`))
    return
  }
  deps.openResume()
}

/**
 * Sessions in this directory that can be resumed. Capped at 50: beyond that they can't be
 * told apart by date anyway.
 */
export function sessionChoices(deps: InteractiveDeps): SessionInfo[] {
  return deps.store.listSessions({ directory: deps.cwd, limit: 50 })
}

/** A pipe cannot ask which row to choose; prefer the newest session that is not current. */
export function pipedResumeTarget(sessions: readonly SessionInfo[], currentID: string): SessionInfo | undefined {
  return sessions.find((session) => session.id !== currentID)
}

/**
 * Resume an old session.
 *
 * Two things done together; leave out either and it breaks:
 *   ① Swap the current session — otherwise new messages are written into another
 *      session, with no error
 *   ② Replay history into the scrollback — otherwise "it remembers, you can't see", and
 *      people start repeating what they already said
 */
export function restore(
  deps: InteractiveDeps,
  info: SessionInfo,
  options: { replay?: boolean } = {},
): void {
  let switched: SwitchResult
  try {
    switched = resumeSession(deps, info.id)
  } catch (error) {
    if (!(error instanceof SessionInUseError)) throw error
    deps.receipt(theme.yellow(`  ⌁ ${error.message}`))
    return
  }
  const { history, stoppedAgents } = switched
  // The renderer may be holding a half line of markdown the previous session never closed
  deps.renderer.reset()

  let restored = info.messages
  deps.renderer.resetPlan()
  if (options.replay !== false) {
    restored = replay(history, {
      line: (text) => deps.renderer.line(text),
      handle: (event) => deps.renderer.handle(event),
    })
    // After replay, finalize the half line markdown is holding, so it doesn't stick to
    // the first thing the user says next
    deps.renderer.reset()
  }
  deps.receipt(theme.dim(`  ⏎ ${t.resumed(restored)}`))
  if (stoppedAgents > 0) deps.receipt(theme.dim(`  · ${t.agentsStopped(stoppedAgents)}`))
  // After "resumed": for a nearly full session the reminder then won't jump ahead of
  // "restored N messages" and read as if it were about another session
  deps.settleContext()
}



/**
 * `/context` (alias `/content`): what's in the window right now.
 *
 * ── Why this command exists ──
 * The cell on the status line only answers "how much is left", while the decision people
 * really need to make when the window is nearly full is "which chunk to cut". That
 * decision depends on the composition: if 80% is tool results, the answer is compaction;
 * if 80% is the system prompt, the answer is stop piling things into AGENTS.md. A gauge
 * that only reports the total keeps people guessing wrong.
 */
function contextCommand(deps: InteractiveDeps): void {
  deps.reply(renderContextReport(deps.measure(), deps.spec(), process.stdout.columns ?? 80))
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
async function checkCommand(arg: string, deps: InteractiveDeps): Promise<void> {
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
async function upgradeCommand(arg: string, deps: InteractiveDeps): Promise<void> {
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

/**
 * `/compact [auto on|off] [what to keep]`: fold history into handoff notes.
 *
 * ── It folds **the copy sent to the model**, not the one in the store ──
 * See CompactPart in session/schema.ts: not a word of the original is deleted; it's all
 * still in the store, and `/resume` replays it. So this command is safe — the worst case
 * is a poorly written summary, and even then the original is still there and `/resume`
 * can pick it back up.
 *
 * ── The argument is free text, not a subcommand ──
 * Apart from the `auto` branch, everything that follows is handed as-is to the compaction
 * agent as "what to take special care to keep this time" (see CompactRequest.focus).
 * Compaction is lossy, and only the user knows which part can't afford the loss — looking
 * at a whole session, the model can't tell that "those three lines of error are the
 * whole point of the last two days".
 */
async function compactCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  const words = arg.split(/\s+/).filter(Boolean)
  if (words[0]?.toLowerCase() === "auto") {
    autoCompactCommand(words.slice(1).join(" ").toLowerCase(), deps)
    return
  }
  const outcome = await compactSession(deps, { ...(arg.length > 0 ? { focus: arg } : {}) })
  if (outcome.status === "nothing") deps.reply(theme.dim(`  ${t.compactNothing}`))
}

/**
 * `/skills` — which playbooks are at hand, and which ones failed to load.
 *
 * "The broken ones" must be spelled out: when a skill is missing its description or has
 * a space in its name, the symptom is that it **doesn't show up at all**, and all the
 * user has is "but I definitely wrote one". The error must say which file and what's
 * wrong.
 */
const statusName = (status: "queued" | "running" | "exited") => ({
  queued: uiText("waiting", "排队中", "待機中"), running: uiText("running", "运行中", "実行中"), exited: uiText("finished", "已结束", "終了"),
})[status]

const originName = (origin: string) => origin === "project" ? uiText("from this project", "此项目", "このプロジェクト") : uiText("yours", "个人", "個人")

function skillsCommand(deps: InteractiveDeps): void {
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
async function mcpCommand(arg: string, deps: InteractiveDeps): Promise<void> {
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
async function trustCommand(arg: string, deps: InteractiveDeps): Promise<void> {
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

/** `/compact auto [on|off]`: the auto-compaction switch, remembered in config */
function autoCompactCommand(arg: string, deps: InteractiveDeps): void {
  let next: boolean
  if (arg.length === 0) next = !deps.autoCompact()
  else if (arg === "on") next = true
  else if (arg === "off") next = false
  else {
    deps.reply(theme.red(`  ${t.unknownThink(arg)}`) + theme.dim(`\n  ${t.autoCompactUsage}`))
    return
  }
  deps.setAutoCompact(next)
  const { budget, compactAt } = deps.meter.snapshot
  const line = theme.dim("  ") + theme.bold(next ? t.autoCompactOn : t.autoCompactOff)
  deps.reply(`${line}\n${theme.dim(`  ${next ? t.autoCompactOnHint(budget > 0 ? Math.round((compactAt / budget) * 100) : 100) : t.autoCompactOffHint}`)}`)
}

/**
 * `/language [interface|reply] [auto|en|zh|ja]`.
 *
 * Two separate settings because they really are different: the interface language is
 * this program's own copy, the reply language is what the model speaks. A native Chinese
 * speaker working in Japan wants an English UI with Chinese replies — tie them together
 * and half the people always have to make do.
 */
function languageCommand(arg: string, deps: InteractiveDeps): void {
  const parts = arg.split(/\s+/).filter((part) => part.length > 0)
  const kind = parts[0]
  const value = parts[1]

  if (kind === undefined) {
    deps.reply(
      theme.dim("  ") +
        t.currentLanguage(languageLabel(deps.language.interface), languageLabel(deps.language.reply)) +
        "\n" +
        theme.dim(`  ${t.languageUsage}`),
    )
    return
  }
  if (kind !== "interface" && kind !== "reply") {
    deps.reply(theme.red(`  ${t.unknownLanguageKind(kind)}`) + "\n" + theme.dim(`  ${t.languageUsage}`))
    return
  }
  const label = kind === "interface" ? t.languageInterface : t.languageReply
  if (value === undefined) {
    deps.reply(
      theme.dim("  ") +
        t.languageSwitched(label, languageLabel(deps.language[kind])) +
        "\n" +
        theme.dim(`  ${t.languageUsage}`),
    )
    return
  }
  if (!isLanguageChoice(value)) {
    deps.reply(theme.red(`  ${t.unknownLanguage(value, LANGUAGE_CHOICES.join(", "))}`))
    return
  }

  deps.language[kind] = value
  // The interface language switches immediately; the reply language takes effect next
  // turn — it's spliced into the system prompt, and the running turn was sent long ago
  if (kind === "interface") setInterfaceLanguage(value)
  rememberLanguage(kind, value)
  // ★ The label must be **fetched again** after switching languages: if it still says
  //   "interface language" in the old language after switching to Japanese, the very first
  //   line of feedback is in the old language and looks like the switch didn't work
  const settled = kind === "interface" ? t.languageInterface : t.languageReply
  deps.reply(theme.dim("  ") + t.languageSwitched(settled, languageLabel(value)))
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

function describe(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error))
}
