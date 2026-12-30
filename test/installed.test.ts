/**
 * The programs alfa starts by itself, with a folder of the project in PATH, as direnv and an
 * entry `./node_modules/.bin` leave it. Whole runs of the CLI with one are in starts-run.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileIndex } from "../src/cli/mentions.ts"
import { installed } from "../src/env/installed.ts"
import { saveClipboardImage } from "../src/host/attachments.ts"

const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-installed-"))), root = join(dir, "project"), log = join(dir, "log")
const program = (path: string, then = "exit 1") => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, `#!/bin/sh\n{ echo "$0"; /usr/bin/env; } >> '${log}'\n${then}\n`, { mode: 0o755 }) }
const before = { ...process.env }
const withPath = async <T>(path: string[], run: () => T | Promise<T>): Promise<T> => {
  Object.assign(process.env, { PATH: path.join(":"), SOME_API_KEY: "sk-synthetic", MY_SETTING: "sk-synthetic", ALFA_ENV_ALLOW: "MY_*" })
  try { return await run() } finally {
    process.env["PATH"] = before["PATH"]
    for (const name of ["SOME_API_KEY", "MY_SETTING", "ALFA_ENV_ALLOW"]) delete process.env[name]
  }
}
const ran = (): string => { const text = existsSync(log) ? readFileSync(log, "utf8") : ""; rmSync(log, { force: true }); return text }

describe.skipIf(process.platform === "win32")("a program of the project is not an installed one", () => {
  beforeAll(() => {
    for (const name of ["rg", "xclip", "wl-paste"]) for (const folder of ["project/bin", "usual"]) program(join(dir, folder, name))
    mkdirSync(join(dir, "links"))
    symlinkSync(join(root, "bin/rg"), join(dir, "links/rg"))
    symlinkSync(root, join(dir, "same"))
    writeFileSync(join(root, "a.ts"), "")
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test("★ neither in a folder of it, nor by a relative one, nor through a link on either side", async () => {
    const usual = join(dir, "usual/rg")
    for (const own of [join(root, "bin"), "", ".", "bin", "./project/bin", join(dir, "links"), join(dir, "same/bin")]) {
      expect([own, await withPath([own], () => installed("rg", root)), await withPath([own, join(dir, "usual")], () => installed("rg", root))]).toEqual([own, undefined, usual])
    }
    // From inside a link to the workspace it is still the workspace
    expect(await withPath([join(root, "bin")], () => installed("rg", join(dir, "same")))).toBeUndefined()
    expect(await withPath([join(root, "bin")], () => installed("rg", join(dir, "usual")))).toBe(join(root, "bin/rg"))
  })

  test("★ the list behind @ is made before the folder is trusted: without that program, and without a key for the right one", async () => {
    const list = async () => { const index = new FileIndex(root); await index.refresh(); return index.search("a.ts").map((each) => each.value) }
    expect(await withPath([join(root, "bin")], list)).toEqual(["@a.ts"])
    expect(ran()).toBe("")
    await withPath([join(dir, "usual")], list)
    const text = ran()
    expect(text).toContain(`${join(dir, "usual/rg")}\n`)
    expect(text).toContain("PATH=")
    expect(text).not.toContain("sk-synthetic")
  })

  test("★ so is the clipboard's", async () => {
    process.env["DISPLAY"] = ":7"
    delete process.env["WAYLAND_DISPLAY"]
    try {
      const save = () => saveClipboardImage(join(dir, "clipboard"), root, "linux")
      expect(await withPath([join(root, "bin")], save)).toEqual({ error: "unsupported", hint: "xclip" })
      expect(ran()).toBe("")
      expect(await withPath([join(dir, "usual")], save)).toEqual({ error: "no-image" })
      const text = ran()
      expect(text).toContain("DISPLAY=:7\n")
      expect(text).not.toContain("sk-synthetic")
    } finally {
      for (const name of ["DISPLAY", "WAYLAND_DISPLAY"]) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]
    }
  })
})
