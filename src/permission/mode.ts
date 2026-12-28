/**
 * The permission modes, from strict to loose.
 *
 *   confirm      the user approves every call, reads included
 *   default      reads, searches and commands that only look run; the rest asks
 *   acceptEdits  default, and edits in the workspace run too, except of protected paths
 *   plan         only what changes nothing runs, until the user approves a plan
 *   auto         no questions; what isn't plainly harmless is scored by a classifier, and a
 *                major risk goes back to the agent
 *   bypass       everything runs
 *
 * The user's own rules (user-rules.ts) hold in all of them, bypass included: a deny refuses,
 * an ask asks. ★ A mode grants nothing that outlives it: leaving auto or bypass restores the
 * rules as they were.
 */

import { t } from "../i18n/index.ts"

export type PermissionMode = "confirm" | "default" | "acceptEdits" | "plan" | "auto" | "bypass"

/**
 * In shift-tab order. ⚠ bypass isn't in it: one key too many must not be what switches the
 * last question off. It comes from the command line, the settings or a host program.
 */
export const MODES: readonly PermissionMode[] = ["confirm", "default", "acceptEdits", "plan", "auto"] as const

/** Every mode there is, for places where the user spells one out */
export const ALL_MODES: readonly PermissionMode[] = [...MODES, "bypass"] as const

/**
 * The gate's own safe default; once everything is wired up, the product entry point
 * explicitly selects the main path, auto.
 */
export const DEFAULT_MODE: PermissionMode = "default"

/**
 * For a mode name in config.json that this version doesn't know. ★ It may come from a newer
 * version, or be a typing mistake for something strict, so it becomes the strictest mode and
 * never a looser one. It used to become auto.
 */
export const UNKNOWN_MODE: PermissionMode = "confirm"

/** Runs without asking the user first, with access to the whole account */
export function runsFreely(mode: PermissionMode): boolean {
  return mode === "auto" || mode === "bypass"
}

interface ModeInfo {
  /** Canonical mode name shown in the live status bar */
  label: string
  /** One-line explanation shown by /permission and after explicit command changes */
  hint: string
}

/**
 * Display text for the modes.
 *
 * **Fetched fresh every time**, not made a module-level constant: the UI language can
 * be changed at runtime with /language, and a constant table frozen at import time
 * won't follow — a slip like that only surfaces on some line after the language
 * switch, and is hard to trace back to its cause.
 *
 * The mode names themselves are not translated: they are the
 * argument to `/permission <mode>`, and once translated the user couldn't type them.
 */
export function modeInfo(mode: PermissionMode): ModeInfo {
  switch (mode) {
    case "confirm":
      return { label: t.modeConfirm, hint: t.modeConfirmHint }
    case "default":
      return { label: t.modeDefault, hint: t.modeDefaultHint }
    case "acceptEdits":
      return { label: t.modeAcceptEdits, hint: t.modeAcceptEditsHint }
    case "plan":
      return { label: t.modePlan, hint: t.modePlanHint }
    case "auto":
      return { label: t.modeAuto, hint: t.modeAutoHint }
    case "bypass":
      return { label: t.modeBypass, hint: t.modeBypassHint }
  }
}

/** The mode names a host program uses. `dontAsk` is default with a refusal wherever it would ask */
export const WIRE_MODES = ["default", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk"] as const
export type WireMode = (typeof WIRE_MODES)[number]

/** confirm has no name of its own there; to a host it is default, which asks too */
export function wireMode(mode: PermissionMode, dontAsk = false): WireMode {
  switch (mode) {
    case "confirm":
    case "default":
      return dontAsk ? "dontAsk" : "default"
    case "bypass":
      return "bypassPermissions"
    default:
      return mode
  }
}

export interface ModeChoice {
  mode: PermissionMode
  dontAsk: boolean
}

/** From the one that lets the least run. In plan nothing is changed at all */
const LADDER: readonly PermissionMode[] = ["plan", "confirm", "default", "acceptEdits", "auto", "bypass"]

/**
 * May a message from another session set off work in this one? ★ Not from a session that may do
 * less itself: what its user keeps it from doing it would have done here.
 *
 * @param from Its mode as `modeName` gives it, "" if it is not known
 */
export function maySetOff(from: string, to: ModeChoice): boolean {
  const sender = parseMode(from)
  return sender !== undefined && !sender.dontAsk && sender.mode !== "plan" && LADDER.indexOf(sender.mode) >= LADDER.indexOf(to.mode)
}

/** As `parseMode` takes it */
export const modeName = ({ mode, dontAsk }: ModeChoice): string => (dontAsk ? "dontAsk" : mode)

/** undefined = no such name */
export function fromWireMode(name: string): ModeChoice | undefined {
  if (!(WIRE_MODES as readonly string[]).includes(name)) return undefined
  const wire = name as WireMode
  if (wire === "dontAsk") return { mode: "default", dontAsk: true }
  return { mode: wire === "bypassPermissions" ? "bypass" : wire, dontAsk: false }
}

/** What `--permission` takes: alfa's names and a host's */
export const MODE_NAMES: readonly string[] = [...ALL_MODES, "dontAsk"]

export function parseMode(value: string): ModeChoice | undefined {
  const mode = normalizeMode(value)
  if (mode) return { mode, dontAsk: false }
  const wire = WIRE_MODES.find((name) => name.toLowerCase() === value.trim().toLowerCase())
  return wire && fromWireMode(wire)
}

/** What the user typed → a mode. Capitals don't matter; there are no aliases */
export function normalizeMode(value: string): PermissionMode | undefined {
  const typed = value.trim().toLowerCase()
  return ALL_MODES.find((mode) => mode.toLowerCase() === typed)
}

/** The next mode. Wraps back to the start at the end; from bypass it goes to the strictest */
export function nextMode(mode: PermissionMode): PermissionMode {
  const at = MODES.indexOf(mode)
  return MODES[(at + 1) % MODES.length]!
}
