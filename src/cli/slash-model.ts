/** Slash commands about how the model works: which one, how hard it thinks, how many at once, in which language. */
import { FLOW_WINDOW, FLOW_WINDOW_MAX, FLOW_WINDOW_MIN, isFlowWindow, MAX_AGENT_JOBS } from "../agent/flow.ts"
import { rememberLanguage } from "../config/config.ts"
import { isLanguageChoice, LANGUAGE_CHOICES, languageLabel, setInterfaceLanguage, t } from "../i18n/index.ts"
import { isReasoningEffort, type ReasoningEffort } from "../llm/types.ts"
import { compact as compactNumber, windowSize } from "../util/format.ts"
import type { InteractiveDeps } from "./slash.ts"
import { theme } from "./theme.ts"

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
export function thinkCommand(arg: string, deps: InteractiveDeps): void {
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
export function effortCommand(arg: string, deps: InteractiveDeps): void {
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
export function agentflowCommand(arg: string, deps: InteractiveDeps): void {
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
 * `/setting`: lay out all settings on one screen.
 *
 * ── Why this command does almost nothing itself ──
 * That screen needs arrow keys and a cell that accepts characters, and pipes have none of
 * that. So this only **decides whether that screen exists**: if so, open it;
 * if not, fall back to the way out it always had — slash commands one by one. The
 * fallback lists the command names because this person has just proven they can't
 * remember them (otherwise they wouldn't have typed this one).
 */
export async function settingCommand(deps: InteractiveDeps): Promise<void> {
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
export async function modelCommand(arg: string, deps: InteractiveDeps): Promise<void> {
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

/**
 * `/language [interface|reply] [auto|en|zh|ja]`.
 *
 * Two separate settings because they really are different: the interface language is
 * this program's own copy, the reply language is what the model speaks. A native Chinese
 * speaker working in Japan wants an English UI with Chinese replies — tie them together
 * and half the people always have to make do.
 */
export function languageCommand(arg: string, deps: InteractiveDeps): void {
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
