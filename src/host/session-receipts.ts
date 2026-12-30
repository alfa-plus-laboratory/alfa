/**
 * The lines a session leaves in the transcript about things nobody typed: a background
 * process or a subagent that started or ended, a reply the program had to ask for again.
 *
 * Something running, or spending money, in the background should at least leave one line
 * when it starts and one when it ends: a dev server that quietly died leaves the user
 * debugging an unreachable port for ages with no clue on screen.
 */
import type { RecoveryKind, UIEvent } from "../agent/events.ts"
import { t, uiText } from "../i18n/index.ts"
import type { JobSnapshot } from "../tool/background.ts"
import type { JobEvent } from "../tool/bash/jobs.ts"
import { compact as compactNumber } from "../util/format.ts"
import type { Notice } from "./types.ts"

export function jobReceipt(event: JobEvent): Notice {
  if (event.kind === "started") return { tone: "info", mark: "▸", text: t.jobStarted(event.job.id, event.job.command) }
  const text = event.stopped ? t.jobStopped(event.job.id) : t.jobEnded(event.job.id, exitLabel(event.job.exit, event.job.signal))
  // A non-zero exit is drawn in red: a background build failing and it finishing are
  // two entirely different things
  const bad = !event.stopped && event.job.exit !== 0 && event.job.exit !== undefined
  return bad ? { tone: "bad", mark: "✗", text } : { tone: "good", mark: "·", text, quiet: true }
}

export function agentReceipt({ kind, job }: { kind: "started" | "exited"; job: JobSnapshot }): Notice {
  if (kind === "started") return { tone: "info", mark: "▸", text: t.agentStarted(job.id, job.command) }
  // A stopped one (exit is null) doesn't count as a failure: the user pressed that
  // themselves, and a red ✗ would only make them think something went wrong
  const bad = job.signal === undefined && job.exit !== 0
  const how = job.signal
    ? t.agentStopped
    : bad
      ? t.agentFailed(t.jobExitCode(String(job.exit ?? "?")))
      : `${t.agentDone(job.steps ?? 0)} · ${t.ctxSpentShort(compactNumber(job.tokensIn ?? 0), compactNumber(job.tokensOut ?? 0))}`
  const text = t.agentEnded(job.id, how)
  return bad ? { tone: "bad", mark: "✗", text } : { tone: "good", mark: "·", text, quiet: true }
}

export function recoveryReceipt(kind: RecoveryKind): Notice {
  return { tone: "info", mark: "↻", text: recoveryLine(kind), quiet: true }
}

export function clearedReceipt(event: Extract<UIEvent, { type: "results.cleared" }>): Notice {
  return { tone: "info", mark: "⌦", quiet: true, text: uiText(
    `context nearly full: ${event.results} old tool results set aside, ${compactNumber(event.tokensBefore - event.tokensAfter)} freed`,
    `上下文将满：已移出 ${event.results} 条旧工具结果，释放 ${compactNumber(event.tokensBefore - event.tokensAfter)}`,
    `コンテキストが残りわずか：古いツール結果 ${event.results} 件を外し、${compactNumber(event.tokensBefore - event.tokensAfter)} を空けました`,
  ) }
}

/**
 * A one-line description of how it exited. Killed by a signal and exit 1 are two
 * different things; don't write both as "failed"
 */
function exitLabel(exit: number | null | undefined, signal: string | undefined): string {
  if (signal) return t.jobExitKilled(signal)
  if (exit === undefined) return uiText("exit code unknown", "退出码未知", "終了コード不明")
  return t.jobExitCode(exit === null ? "?" : String(exit))
}

/** What went wrong with a reply, while the turn goes on */
function recoveryLine(kind: RecoveryKind): string {
  switch (kind) {
    case "repeat": return uiText("the model repeated a call; told it so", "模型重复了同一调用，已提示", "同じ呼び出しの繰り返しをモデルに伝えました")
    case "leaked-call": return uiText("a tool call came out as text; asked for it again", "工具调用被写成了文本，已要求重发", "ツール呼び出しがテキストで出力されたため、再送を求めました")
    case "thinking": return uiText("thinking didn't come to an end; asking again without it", "思考没有结束，关闭思考后重试", "思考が終わらないため、思考なしで再試行します")
    case "empty": return uiText("the reply was empty; asked again", "回复为空，已重新请求", "空の応答だったため、再度求めました")
    case "truncated": return uiText("the reply hit the output limit; asked for the rest", "回复达到输出上限，已要求继续", "応答が出力上限に達したため、続きを求めました")
    case "invalid-call": return uiText("a tool call was wrong again; told the model so", "工具调用再次出错，已提示模型", "ツール呼び出しが再び誤っていたため、モデルに伝えました")
    case "cut-call": return uiText("a tool call was cut off and didn't run", "工具调用被截断，未执行", "ツール呼び出しが途中で切れ、実行されませんでした")
  }
}
