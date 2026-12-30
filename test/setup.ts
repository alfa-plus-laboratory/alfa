/**
 * Runs before the test files (bunfig.toml): a home of their own.
 *
 * The suite opens sessions, stores approvals and writes tool output. With the developer's
 * home that is the alfa they work with, and a plain `bun test` once migrated its database.
 *
 * ⚠ HOME only reaches the processes a test starts with this environment. In this one Bun's
 *   homedir() keeps the value it began with, so the two directories are named as well.
 */
import { afterAll } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "alfa-test-home-"))
Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config") })
afterAll(() => rmSync(home, { recursive: true, force: true }))
