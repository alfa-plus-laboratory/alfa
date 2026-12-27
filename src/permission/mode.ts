/**
 * The three modes are kept for config compatibility. auto keeps host-level access and
 * lets the AI decide ordinary operations; major risks and failed reviews go back to the
 * agent, with no confirmation box for the user — this is not a return to the old judge's
 * "ask whenever it touches the network or crosses directories".
 * default lets ordinary operations the rules approve go straight through; confirm asks
 * every time even for those. Neither mode adds a hidden deny tier outside those rules.
 * ★ An AI approval is valid for this one operation only; leaving auto restores the
 * original rules and leaves no invisible grant behind.
 */

import { t } from "../i18n/index.ts"

/**
 * ⚠ acceptEdits, plan and bypass have a name so far and nothing else: the gate treats them
 *   like default. Until it doesn't they stay out of MODES, so nobody can pick "plan" and
 *   get edits.
 */
export type PermissionMode = "confirm" | "default" | "acceptEdits" | "plan" | "auto" | "bypass"

/** What can be picked, in shift-tab order. Strict → loose, so muscle memory can form. */
export const MODES: readonly PermissionMode[] = ["confirm", "default", "auto"] as const

/**
 * The gate's own safe default; once everything is wired up, the product entry point
 * explicitly selects the main path, auto.
 */
export const DEFAULT_MODE: PermissionMode = "default"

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
 * The mode names (confirm/default/auto) themselves are not translated: they are the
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

/** undefined = no such name. Whether the mode is one to offer is the caller's question (MODES) */
export function fromWireMode(name: string): { mode: PermissionMode; dontAsk: boolean } | undefined {
  if (!(WIRE_MODES as readonly string[]).includes(name)) return undefined
  const wire = name as WireMode
  if (wire === "dontAsk") return { mode: "default", dontAsk: true }
  return { mode: wire === "bypassPermissions" ? "bypass" : wire, dontAsk: false }
}

export function isPermissionMode(value: string): value is PermissionMode {
  return (MODES as readonly string[]).includes(value)
}

/**
 * What the user typed → a mode. The command line keeps no historical aliases; the
 * project is unreleased, and a clean vocabulary matters more than compatibility for
 * users who don't exist.
 */
export function normalizeMode(value: string): PermissionMode | undefined {
  const trimmed = value.trim().toLowerCase()
  if (isPermissionMode(trimmed)) return trimmed
  return undefined
}

/** The next mode. Wraps back to the start at the end. */
export function nextMode(mode: PermissionMode): PermissionMode {
  const at = MODES.indexOf(mode)
  return MODES[(at + 1) % MODES.length]!
}
