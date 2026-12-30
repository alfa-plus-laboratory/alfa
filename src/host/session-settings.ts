/**
 * The user's choices as this session knows them, and where a change is kept.
 *
 * A driven session leaves the user's configuration alone (HostOptions.persist), and every
 * command that changes something would have to remember that. So a change goes through here:
 * it holds for the session, and `save` decides whether the file hears of it.
 */
import { isFlowWindow } from "../agent/flow.ts"
import { loadConfig, rememberAgentflow, rememberAutoCompact, rememberEffort, rememberThinking, saveConfig, type Config, type LanguageConfig } from "../config/config.ts"
import { setInterfaceLanguage } from "../i18n/index.ts"
import type { EffortLevel, ReasoningEffort } from "../llm/types.ts"
import type { HostOptions } from "./types.ts"

export type SessionSettings = ReturnType<typeof createSettings>

export function createSettings(options: HostOptions) {
  let { config } = options
  const persist = options.persist !== false
  /** What the user chose for good goes to their configuration, unless this run leaves it alone */
  const save = (write: () => void): void => { if (persist) write() }
  /** Change the configuration: on disk and here, or only here */
  const changeConfig = (change: (config: Config) => void): void => {
    const next = persist ? loadConfig() : structuredClone(config)
    change(next)
    save(() => saveConfig(next))
    config = next
  }
  const language: Required<LanguageConfig> = {
    interface: config.language?.interface ?? "auto",
    reply: config.language?.reply ?? "auto",
  }
  setInterfaceLanguage(language.interface)
  /**
   * Thinking and how hard, read live by every request. undefined = send nothing: never
   * chosen is not the same as off, and a model that thinks on its own goes on doing so.
   *
   * ★ One setting with two handles, `/think` and `/effort`: "none" is thinking off, and a
   *   level is a wish to think. The one touched last wins. Kept apart, they contradicted each
   *   other, and the screen showed a level that no request had.
   */
  let thinking = options.thinking ?? config.thinking
  let effort: EffortLevel | undefined
  const chooseEffort = (value: ReasoningEffort | undefined): void => {
    if (value === "none") thinking = false
    else {
      effort = value
      if (thinking === false) thinking = undefined
    }
  }
  if (config.effort === "none") thinking = options.thinking ?? false
  else effort = config.effort
  // For this run, over what config remembers; null = the model's default
  if (options.effort !== undefined) chooseEffort(options.effort ?? undefined)
  const currentEffort = (): ReasoningEffort | undefined => thinking === false ? "none" : effort
  /** Self-compact when nearly full. **On by default** — see autoCompact in config.ts */
  let autoCompact = config.autoCompact !== false
  /**
   * agentflow: when on, the max number of concurrent subagents; false = off. **Mutable**,
   * `/agentflow` changes it on the spot.
   *
   * It is the single source of truth for three things at once: the scheduler's window
   * (SubagentDeps.flow), the section in the system prompt (prompt/agentflow.ts), and that
   * line on the banner. Keep a copy in each of the three and after a toggle, an error like
   * "the UI says it's on, the model doesn't know" takes a whole turn to surface
   */
  let agentflow: number | false = isFlowWindow(config.agentflow) ? config.agentflow : false

  return {
    get config() { return config },
    /** As the file has it by now, unless this run leaves the file alone */
    stored: () => (persist ? loadConfig() : config),
    reload: () => { if (persist) config = loadConfig() },
    persist, save, change: changeConfig, language,
    /** What a request carries about it. With thinking off, the provider decides what becomes of the level */
    request: () => ({ ...(thinking !== undefined ? { thinking } : {}), ...(effort ? { effort } : {}) }),
    get thinking() { return thinking },
    setThinking: (value: boolean): void => {
      thinking = value
      save(() => rememberThinking(value))
    },
    get effort() { return currentEffort() },
    setEffort: (value: ReasoningEffort | undefined): void => {
      chooseEffort(value)
      save(() => { rememberEffort(effort); rememberThinking(thinking) })
    },
    get autoCompact() { return autoCompact },
    setAutoCompact: (value: boolean): void => {
      autoCompact = value
      save(() => rememberAutoCompact(value))
    },
    get agentflow() { return agentflow },
    setAgentflow: (value: number | false): void => {
      agentflow = value
      save(() => rememberAgentflow(value))
    },
  }
}
