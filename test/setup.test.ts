/** The home the suite works in. See test/setup.ts */
import { expect, test } from "bun:test"
import { configDir, dataDir } from "../src/util/xdg.ts"

test("★ no test reads or writes the data of the alfa installed on this machine", () => {
  for (const dir of [dataDir(), configDir()]) expect(dir).toContain("alfa-test-home-")
})
