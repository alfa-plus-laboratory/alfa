/**
 * How the binary is built. Nothing here compiles anything (script/smoke-binary.ts checks the
 * real file); these guard what a review can miss: a flag dropped, a second list of flags, or
 * a workflow running another Bun than the one whose runtime ships.
 */
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { buildFlags, TARGETS } from "../script/build.ts"
import { currentPlatform } from "../src/update/release.ts"
import pkg from "../package.json"

const REPO = join(import.meta.dir, "..")
const WORKFLOWS = readdirSync(join(REPO, ".github", "workflows")).map((name) => ({
  name,
  text: readFileSync(join(REPO, ".github", "workflows", name), "utf8"),
}))

describe("build flags", () => {
  test("★ every build ignores bunfig.toml and .env in the folder it starts in, and keeps warnings off the screen", () => {
    for (const target of TARGETS) {
      for (const aot of [true, false]) {
        const flags = buildFlags(target, { aot, host: "linux-x64" })
        expect(flags).toContain("--no-compile-autoload-bunfig")
        expect(flags).toContain("--no-compile-autoload-dotenv")
        expect(flags).toContain("--compile-exec-argv=--no-warnings")
      }
    }
  })

  test("AOT only for the machine that builds; anything else, or switched off, is bytecode", () => {
    const kind = (target: string, aot: boolean) => {
      const flags = buildFlags(target, { aot, host: "linux-x64" })
      return [flags.includes("--aot"), flags.includes("--bytecode"), flags.includes(`--target=bun-${target}`)]
    }
    expect(kind("linux-x64", true)).toEqual([true, false, false])
    expect(kind("linux-arm64", true)).toEqual([false, true, true])
    expect(kind("linux-x64", false)).toEqual([false, true, true])
  })

  test("an AOT binary can still load extensions from disk", () => {
    expect(buildFlags("linux-x64", { aot: true, host: "linux-x64" })).toContain("--aot-allow-code-from-disk")
  })

  test("a release carries every platform the program knows a download for", () => {
    const known = ["darwin", "linux", "win32"].flatMap((os) => ["arm64", "x64"].map((arch) => currentPlatform(os, arch)?.key))
    expect(known.filter((key) => key !== undefined).sort()).toEqual(TARGETS)
    const release = WORKFLOWS.find(({ name }) => name === "release.yml")!.text
    expect(JSON.parse(/targets: '(.*)'/.exec(release)![1]!).sort()).toEqual(TARGETS)
  })
})

describe("one definition, used everywhere", () => {
  test("package.json and the workflows build through script/build.ts", () => {
    expect(pkg.scripts.build).toBe("bun script/build.ts")
    for (const { name, text } of WORKFLOWS) expect({ name, direct: /bun build|bun compile|--compile/.test(text) }).toEqual({ name, direct: false })
  })

  test("★ every workflow takes Bun's version from package.json — the version that builds is the runtime that ships", () => {
    expect(pkg.packageManager).toMatch(/^bun@\d+\.\d+\.\d+$/)
    for (const { name, text } of WORKFLOWS) {
      const setups = text.split("oven-sh/setup-bun@").length - 1
      expect({ name, pinned: text.split("bun-version-file: package.json").length - 1 }).toEqual({ name, pinned: setups })
      expect(text).not.toMatch(/bun-version:/)
    }
  })

  test("the types and the minimum version move together with it", () => {
    const minor = /^bun@(\d+\.\d+)/.exec(pkg.packageManager)![1]!
    expect(pkg.engines.bun).toStartWith(`>=${minor}.`)
    expect(pkg.devDependencies["@types/bun"]).toStartWith(`^${minor}.`)
  })
})
