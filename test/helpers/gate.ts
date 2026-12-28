/** A shell line in front of the real gate, asked about the way the bash tool does it. */
import { PermissionGate, type PromptRequest } from "../../src/permission/gate.ts"
import type { PermissionMode } from "../../src/permission/mode.ts"
import { readShell } from "../../src/permission/shell.ts"
import type { PermissionRules } from "../../src/permission/user-rules.ts"
import type { AskInput } from "../../src/tool/types.ts"

export interface Judged {
  /** `ask` = somebody was asked and said yes. `deny` = by a rule, `refused` = by anything else */
  outcome: "run" | "ask" | "deny" | "refused"
  error?: string
  asked?: PromptRequest
}

export interface Setting { root: string; mode?: PermissionMode; workdir?: string; dontAsk?: boolean; unattended?: boolean }

/** @param command ⏎ stands for a new line */
export async function judged(rules: PermissionRules, command: string, { root, mode = "bypass", workdir = root, dontAsk = false, unattended = false }: Setting): Promise<Judged> {
  let asked: PromptRequest | undefined
  const gate = new PermissionGate(async (request) => { asked = request; return "once" }, { root, rules: [rules], unattended, auto: async () => ({ allow: true }) })
  gate.setMode(mode, { dontAsk })
  const text = command.replaceAll("⏎", "\n"), shell = readShell(text, workdir, root, { mayRead: gate.mayRead }), { scan } = shell
  const input: AskInput = {
    permission: "bash", patterns: scan.parseOk && scan.segments.length > 0 ? scan.segments.map((each) => each.raw) : [text], shell, force: scan.forceAsk, forbidAlways: scan.forbidAlways,
    metadata: { command: text, workdir, shellPosix: true, reasons: scan.reasons },
  }
  return gate.ask(input).then(
    (): Judged => (asked ? { outcome: "ask", asked } : { outcome: "run" }),
    (error: Error): Judged => ({ outcome: error.message.includes("is set to deny") ? "deny" : "refused", error: error.message }),
  )
}
