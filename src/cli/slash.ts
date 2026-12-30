/**
 * The slash commands: which there are to dispatch, and which run while a turn is going on.
 * What a command does is in slash-*.ts, by what it is about.
 *
 * Their names, arguments and help lines are in commands.ts. main.ts builds the deps and
 * hands a line to slashCommand.
 */
import { resolve } from "node:path"
import { skillTurn } from "../host/skill-command.ts"
import type { HostSession, TurnInput } from "../host/types.ts"
import { uiText } from "../i18n/index.ts"
import { sandboxBlocked, sandboxBackend, sandboxStatus } from "../security/sandbox.ts"
import type { ToolPart } from "../session/schema.ts"
import { killAll as killAllJobs } from "../tool/bash/jobs.ts"
import { describeError } from "../util/redact.ts"
import { Activity } from "./activity.ts"
import type { ApprovalDraft } from "./confirm.ts"
import { renderCacheMetrics } from "./context.ts"
import { renderCacheOverview } from "./debugger.ts"
import type { Choice } from "./form.ts"
import { helpText } from "./help.ts"
import { LiveRegion } from "./live.ts"
import { Renderer, toolDetails } from "./render.ts"
import type { ResetTarget } from "./reset.ts"
import { rewindCommand } from "./rewind.ts"
import { sandboxMessage } from "./sandbox-message.ts"
import { cleanHistoryCommand, clearCommand, compactCommand, contextCommand, resetCommand, resumeCommand } from "./slash-history.ts"
import { agentflowCommand, effortCommand, languageCommand, modelCommand, settingCommand, thinkCommand } from "./slash-model.ts"
import { checkCommand, initCommand, mcpCommand, permissionCommand, skillsCommand, trustCommand } from "./slash-project.ts"
import { upgradeCommand } from "./slash-upgrade.ts"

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
    /** See HostView.writing */
    writing(): boolean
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
 * queue (see onSubmitBusy in cli/interactive.ts).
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
    } catch (error) { deps.reply(describeError(error)) }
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
    } catch (error) { deps.reply(describeError(error)) }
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
    deps.reply(sandboxMessage({ preference: deps.access.sandboxEnabled, active: deps.access.sandboxActive, backend: sandboxBackend(deps.access.root), blocked: sandboxBlocked(deps.access.root) }))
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
