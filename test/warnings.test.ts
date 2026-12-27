import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { captureWarnings } from "../src/util/warnings.ts"
import { EXEC_ARGV } from "../script/build.ts"

const MODULE = pathToFileURL(join(import.meta.dir, "..", "src", "util", "warnings.ts")).href

/**
 * This can only be verified with a child process: the default warning print happens in
 * the native layer, and patching `process.stderr.write` in the same process does not
 * catch it (tried it; even console.error doesn't catch it). The only evidence that
 * counts is **whether that line actually shows up on another process's stderr**.
 */
async function run(args: string[], body: string): Promise<{ out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, ...args, "-e", body], { stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out, err }
}

const OVERFLOW = `clearTimeout(setTimeout(() => {}, 9_999_999_999)); await Bun.sleep(30)`

describe("process warnings stay off the terminal", () => {
  test("control: without the flag, the warning prints to stderr with its stack", async () => {
    const { err } = await run([], OVERFLOW)
    expect(err).toContain("TimeoutOverflowWarning")
  }, 15_000)

  // Both halves in one run: silence alone would also pass if the warning were simply lost
  test("with the arguments built into the binary, nothing is printed and the listener still gets it", async () => {
    const { out, err } = await run(
      EXEC_ARGV,
      `import { captureWarnings } from ${JSON.stringify(MODULE)}
captureWarnings()
process.on("warning", (warning) => console.log(warning.name))
${OVERFLOW}`,
    )
    expect(err).toBe("")
    expect(out.trim()).toBe("TimeoutOverflowWarning")
  }, 15_000)

  test("installing twice still adds one listener — each extra would duplicate the log", () => {
    const before = process.listenerCount("warning")
    captureWarnings()
    captureWarnings()
    const after = process.listenerCount("warning")
    expect(after).toBeLessThanOrEqual(before + 1)
  })
})
