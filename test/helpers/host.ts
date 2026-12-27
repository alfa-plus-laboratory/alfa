/**
 * A session assembled in this process, with a front end that only writes down what it is
 * told. For what a host program sees; the CLI's own output is helpers/cli.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { UIEvent } from "../../src/agent/events.ts"
import { loadAuth } from "../../src/config/auth.ts"
import { loadConfig } from "../../src/config/config.ts"
import { openSession } from "../../src/host/session.ts"
import type { HostOptions, HostSession, HostView, Notice } from "../../src/host/types.ts"
import { buildRegistry } from "../../src/llm/setup.ts"
import type { ModelInfo } from "../../src/llm/types.ts"

export interface HostBench {
  root: string
  /** What the front end was told, in order */
  events: UIEvent[]
  notices: Notice[]
  /** @param info what is known about the model, whatever its server or the configuration says */
  open(options?: Partial<HostOptions>, view?: Partial<HostView>, info?: Partial<ModelInfo>): Promise<HostSession>
  /** The user's config.json as it is on disk now */
  config(): any
  /** Merged over it, for the sessions opened from now on */
  setConfig(more: Record<string, unknown>): void
  close(): Promise<void>
}

/** @param config merged over a config with one keyless provider "stub" and its model "m", which isn't taken for a small one because it runs here */
export function hostBench(server: { url: string }, config: Record<string, unknown> = {}, model: Record<string, unknown> = {}): HostBench {
  const dir = mkdtempSync(join(tmpdir(), "alfa-host-")), root = join(dir, "workspace"), file = join(dir, "config", "alfa", "config.json")
  mkdirSync(root)
  mkdirSync(join(dir, "config", "alfa"), { recursive: true })
  writeFileSync(file, JSON.stringify({
    check: false, language: { interface: "en" }, model: "stub/m", classifier: { enabled: false },
    providers: { stub: { type: "openai-chat", baseURL: server.url, noKey: true, models: { m: { profile: "full", ...model } } } },
    folders: { [root]: { trust: "trusted", seenAt: "2026-01-01" } },
    ...config,
  }))
  const before = { config: process.env["XDG_CONFIG_HOME"], data: process.env["XDG_DATA_HOME"] }
  process.env["XDG_CONFIG_HOME"] = join(dir, "config")
  process.env["XDG_DATA_HOME"] = join(dir, "data")
  const opened: HostSession[] = [], events: UIEvent[] = [], notices: Notice[] = []
  return {
    root, events, notices,
    async open(options = {}, view = {}, info) {
      const stored = options.config ?? loadConfig(), registry = options.registry ?? buildRegistry({ config: stored, auth: options.auth ?? loadAuth() })
      if (info) {
        const resolve = registry.resolve.bind(registry)
        registry.resolve = (spec, more) => { const found = resolve(spec, more); return { ...found, info: { ...found.info, ...info } } }
      }
      const resolved = registry.resolve("stub/m")
      if (options.model && !options.registry) {
        // What a test says about its model holds, whatever the session finds out about the server
        const { spec, info } = options.model, known = registry.resolve.bind(registry)
        registry.resolve = (asked, how) => asked === spec || asked === "stub/m" ? { ...known("stub/m", how), info } : known(asked, how)
      }
      const host = await openSession({
        cwd: root, root, config: stored, registry, model: { spec: "stub/m", ref: resolved.info.ref, info: resolved.info }, mode: "auto", title: false, reachable: false, ...options,
      }, {
        event: event => { events.push(event) },
        permission: async () => "reject",
        ask: async () => ({ kind: "unavailable" }),
        notice: notice => { notices.push(notice) },
        reply: () => {},
        ...view,
      })
      opened.push(host)
      return host
    },
    config: () => JSON.parse(readFileSync(file, "utf8")),
    setConfig(more) { writeFileSync(file, JSON.stringify({ ...this.config(), ...more })) },
    async close() {
      for (const host of opened) await host.close()
      for (const [key, value] of [["XDG_CONFIG_HOME", before.config], ["XDG_DATA_HOME", before.data]] as const) value === undefined ? delete process.env[key] : (process.env[key] = value)
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
