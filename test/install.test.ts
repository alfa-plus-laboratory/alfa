/**
 * install.sh against a small stand-in release. What matters is which file it takes and when
 * it refuses: a wrong choice here means an unverified program on someone's PATH, or an
 * install that can't work at all. install.ps1 follows the same steps; Windows CI runs it
 * through script/smoke-install.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { prepareRelease } from "../script/release-assets.ts"
import { install } from "../script/smoke-install.ts"
import { assetName, currentPlatform } from "../src/update/release.ts"

const REPO = join(import.meta.dir, "..")
const NAME = assetName(currentPlatform() ?? { key: "linux-x64", ext: "" })
const PROGRAM = Buffer.from("#!/bin/sh\necho 9.9.9\n")
let dir: string
let sums: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "alfa-release-"))
  writeFileSync(join(dir, NAME), PROGRAM)
  sums = prepareRelease(dir)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const run = (answer?: (name: string) => number | Uint8Array | undefined, env: Record<string, string> = {}) =>
  install({ dir, shell: ["sh", join(REPO, "install.sh")], ...(answer ? { answer } : {}), env })

test("a release lists both the raw file and the .gz — versions up to 0.19 look for the raw line", () => {
  expect(sums.split("\n").map((line) => line.replace(/^[0-9a-f]{64} {2}/, ""))).toEqual([NAME, `${NAME}.gz`, ""])
})

describe.skipIf(process.platform === "win32")("install.sh", () => {
  test("takes the .gz, checks it, installs what was inside", async () => {
    const result = await run()
    expect(result.asked).toEqual(["checksums.txt", `${NAME}.gz`])
    expect(result.output).toContain("checksum ok")
    expect(result.output).toMatch(/version\s+9\.9\.9/)
    expect(result.file).toEqual(PROGRAM)
  })

  test("a release from before the .gz existed still installs", async () => {
    const old = Buffer.from(sums.replace(/.*\.gz\n/, ""))
    const result = await run((name) => (name === "checksums.txt" ? old : undefined))
    expect(result.asked).toEqual(["checksums.txt", NAME])
    expect(result.file).toEqual(PROGRAM)
  })

  test("a mirror that lists the .gz but doesn't have it falls back to the raw file", async () => {
    const result = await run((name) => (name.endsWith(".gz") ? 404 : undefined))
    expect(result.asked).toEqual(["checksums.txt", `${NAME}.gz`, NAME])
    expect(result.file).toEqual(PROGRAM)
  })

  test("★ under Rosetta a Mac says x86_64, and gets the build for Apple silicon", async () => {
    const bin = mkdtempSync(join(tmpdir(), "alfa-mac-"))
    try {
      for (const [name, text] of [["uname", 'case "$1" in -s) echo Darwin ;; *) echo x86_64 ;; esac'], ["sysctl", 'echo "$TRANSLATED"']] as const) writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 })
      for (const [translated, arch] of [["1", "arm64"], ["0", "x64"], ["", "x64"]] as const) {
        const { asked } = await run(() => 404, { PATH: `${bin}:${process.env["PATH"]}`, TRANSLATED: translated, ALFA_SKIP_CHECKSUM: "1" })
        expect([translated, asked.at(-1)]).toEqual([translated, `alfa-darwin-${arch}`])
      }
    } finally { rmSync(bin, { recursive: true, force: true }) }
  })

  test("★ a damaged file, packed or raw, is refused and nothing is installed", async () => {
    for (const bad of [`${NAME}.gz`, NAME]) {
      const result = await run((name) => (name === bad ? Buffer.from("damaged") : name.endsWith(".gz") ? 404 : undefined))
      expect(result.output).toContain("checksum mismatch")
      expect(result.code).toBe(1)
      expect(result.file).toBeUndefined()
    }
  })

  test("★ no checksums, no install — unless the user said so", async () => {
    const without = (name: string) => (name === "checksums.txt" ? 404 : undefined)
    const refused = await run(without)
    expect(refused.output).toContain("refusing to install unverified")
    expect(refused.file).toBeUndefined()

    const forced = await run(without, { ALFA_SKIP_CHECKSUM: "1" })
    expect(forced.output).toContain("installing without verification")
    expect(forced.file).toEqual(PROGRAM)
  })

  test("★ checksums without a line for this file are the same as none", async () => {
    const result = await run((name) => (name === "checksums.txt" ? Buffer.from(`${"0".repeat(64)}  something-else\n`) : undefined))
    expect(result.output).toContain(`no entry for ${NAME}`)
    expect(result.file).toBeUndefined()
  })
})

// Windows PowerShell 5.1 reads a script file in the system's code page. An em dash then ends
// in a curly quote, which PowerShell takes for a real one: fine in a comment, a parse error
// anywhere else
test("install.ps1 keeps non-ASCII characters to its comments", () => {
  const code = readFileSync(join(REPO, "install.ps1"), "utf8").split("\n").filter((line) => !line.trimStart().startsWith("#"))
  expect(code.filter((line) => /[^\x00-\x7f]/.test(line))).toEqual([])
})
