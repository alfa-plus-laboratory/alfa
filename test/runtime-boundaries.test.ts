/**
 * Approval must not promise broader access than execution actually gets. This guards the
 * distinction in what the model is told; kernel enforcement is exercised separately in
 * sandbox.test.ts, and the words of the card in reasons.test.ts.
 */
import { test, expect } from "bun:test"
import { builtinSkills } from "../src/prompt/builtin-skills.ts"
import { safetyBlock } from "../src/prompt/safety.ts"
import { sessionNote } from "../src/prompt/session-note.ts"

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
