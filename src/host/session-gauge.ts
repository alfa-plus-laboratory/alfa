/**
 * How full the window is.
 *
 * The real number is picked up from step.finish (reported by the provider itself); the
 * estimate is recomputed once at turn boundaries. Computing it every frame won't do: the
 * footer is read on every animation frame, and this number only changes once a turn.
 */
import { ContextMeter, contextReport, type ContextReport } from "../agent/context.ts"
import { WARN_AT } from "../agent/tokens.ts"
import { atPrompt } from "../env/reader.ts"
import { t, uiText } from "../i18n/index.ts"
import type { ModelInfo } from "../llm/types.ts"
import { skillCatalogue, type SkillSet } from "../prompt/skills.ts"
import type { MessageWithParts } from "../session/schema.ts"
import type { ToolDef } from "../tool/types.ts"
import type { HostView } from "./types.ts"

export type Gauge = ReturnType<typeof createGauge>

/** The parts of a request, read anew for every measurement */
export function createGauge({ info, history, system, tools, skills, notice }: {
  info: () => ModelInfo
  history: () => MessageWithParts[]
  system: () => string[]
  tools: () => ToolDef<any>[]
  skills: () => SkillSet
  notice: HostView["notice"]
}) {
  const meter = new ContextMeter(info())

  /** How much is used now, and by whom. If the provider has reported, its number wins */
  const measure = (): ContextReport =>
    contextReport({
      history: history(),
      system: system(),
      tools: tools(),
      // The catalogue section is **split out** of system, not added on top (see
      // agent/context.ts)
      skills: skillCatalogue(skills()),
      info: info(),
      spent: meter.spent,
      ...(meter.real !== undefined ? { reported: meter.real } : {}),
    })

  /**
   * Re-estimate. After compaction, clearing or switching sessions, the number the provider
   * reported no longer holds
   */
  const remeasure = (): void => {
    meter.assume(
      contextReport({
        history: history(),
        system: system(),
        tools: tools(),
        skills: skillCatalogue(skills()),
        info: info(),
      })
        .used,
    )
  }

  /**
   * Whether the nearly-full reminder has fired. Re-armed once compaction/clearing drops it
   * back below the yellow line
   */
  let warnedFull = false
  const settleContext = (): void => {
    remeasure()
    const ratio = meter.snapshot.ratio
    if (ratio < WARN_AT) {
      warnedFull = false
      return
    }
    if (warnedFull) return
    warnedFull = true
    // The reminder fires only once, and as a receipt rather than a popup: it's about
    // something **not broken yet**, and interrupting what the user is doing would be out
    // of proportion
    const percent = Math.round(ratio * 100)
    const line = atPrompt(t.ctxNearlyFull(percent), uiText(`context ${percent}% full`, `上下文已使用 ${percent}%`, `コンテキストは ${percent}% です`))
    notice({ tone: "warn", mark: "⌁", text: line })
  }

  return { meter, measure, remeasure, settleContext }
}
