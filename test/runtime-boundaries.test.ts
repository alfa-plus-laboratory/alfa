/**
 * Approval must not promise broader access than execution actually gets. These checks
 * guard the distinction in both the model's runtime routing and the user's receipt of
 * a permission request; kernel enforcement is exercised separately in sandbox.test.ts.
 */
import { test, expect } from "bun:test"
import { approvalReason, renderRequest } from "../src/cli/confirm.ts"
import type { PromptRequest } from "../src/permission/gate.ts"
import { builtinSkills } from "../src/prompt/builtin-skills.ts"
import { safetyBlock } from "../src/prompt/safety.ts"
import { sessionNote } from "../src/prompt/session-note.ts"

const request = (cause: PromptRequest["cause"]): PromptRequest => ({
  permission: "bash", cause, patterns: ["cat /outside/value"],
  alwaysPatterns: ["cat *"], forbidAlways: false,
  reasons: ["shell redirection"],
})

test("shell approval distinguishes operation consent from path grants in every approval mode", () => {
  for (const cause of ["mode", "structure", "rule"] as const) {
    const text = renderRequest(request(cause))
    expect(text).toContain("does not grant paths or change the OS sandbox")
    expect(text).toContain("/access")
    expect(text).toContain("shell redirection")
    expect(text).not.toContain("flagged:")
  }
  expect(approvalReason(request("mode"))).toContain("not a risk finding")
  expect(approvalReason(request("structure"))).toContain("structure of this command")
})

test("runtime guidance refreshes facts and does not diagnose sandbox failure from errno alone", () => {
  expect(safetyBlock()).toContain("An error message is not yet a cause.")
  const skill = builtinSkills().find((one) => one.source.includes("alfa-sandbox"))!.text
  expect(skill).toContain("Call the `environment` tool for the current state before you explain it")
  expect(skill).toContain("Approving a command does not open a folder")
  expect(skill).toContain("`EPERM` or `EACCES` alone does not show that the sandbox is the cause")
  // In the session itself, while it is on
  const note = sessionNote({ mode: "auto", classifier: true, sandbox: true, grants: [], untrusted: false }, "full")
  expect(note).toContain("approving a command does not add a folder")
  expect(note).toContain("do not suggest switching the sandbox off first")
})
