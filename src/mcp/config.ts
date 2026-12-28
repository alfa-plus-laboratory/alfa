/**
 * MCP server config: where it's defined, what it looks like, how the two places merge.
 *
 * ── Why MCP has project-level config when alfa itself doesn't ──
 * `prompt/skills/alfa-config.md` states plainly that there is no project-level config,
 * and that decision still stands today: which provider the model should use, how big the
 * window is, what the check command is — those belong to **this machine**; having them
 * travel with the repo only makes the same repo behave differently on two machines.
 *
 * MCP is the reverse — which servers a repo hooks up to is precisely a property of **this
 * repo**: the backend repo wants postgres, the frontend repo wants puppeteer, and that
 * doesn't change on another machine. Allowing it only in the home directory means everyone
 * has to reconfigure it after cloning, and nobody knows what to configure.
 *
 * So both are read, but **not from the same file**: the project one is called
 * `.alfa/mcp.json` and only covers MCP. Not reusing the name `config.json` is deliberate —
 * in the notes `/init` generates, that name is marked "roadmap, not a feature", and the
 * model has already gone digging through the project once for that nonexistent file. A new name that holds only one thing is cheaper than an old name
 * whose meaning is already taken.
 *
 * ── ★ A file in the project can name a process to run ──
 * This is the fundamental difference between this config and every other one: `command`
 * is an **execution path**. Clone an unfamiliar repo, cd in, type alfa, and the
 * `.alfa/mcp.json` inside it can make us start a process. So every server that comes from
 * the project carries `origin: "project"`, and the wiring layer asks the user directly
 * once before first connecting to it (see manager.ts). This layer is only responsible for
 * **labeling the origin truthfully**; it makes no allow decision — judgment is left to the
 * layer that can see the user, and once the origin is lost here it can never be recovered
 * later.
 */
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { registerSecret } from "../util/redact.ts"

/** Location of the project's config. Relative to the repo root. */
export const PROJECT_MCP_PATH = join(".alfa", "mcp.json")

/** A program to start (`command`) or an address to call (`url`), never both. validate() sees to it */
export interface McpServerConfig {
  /** The executable to run; it speaks MCP on stdin and stdout */
  command?: string
  args?: string[]
  /** Vars added to the child's environment. Values may use ${NAME} to reference ours */
  env?: Record<string, string>
  /** Working directory. Defaults to the repo root */
  cwd?: string
  /** Address of a server that speaks streamable HTTP */
  url?: string
  /** Sent with every request to `url`. Values may use ${NAME}, and are never shown or logged */
  headers?: Record<string, string>
  /** Which of its tools are offered, by the server's own names; `*` stands for anything. exclude wins */
  tools?: { include?: string[]; exclude?: string[] }
  /** Seconds one call may take without a sign of life. Default 120 */
  timeout?: number
  /**
   * false means "keep the definition but don't connect this time". Deleting the config and
   * switching it off for now are two different things
   */
  enabled?: boolean
}

export interface McpServerEntry extends McpServerConfig {
  name: string
  /**
   * Where this definition came from. **project ones are connected only after asking the
   * user directly**.
   *
   * `library` ones are those on the shelf that the project names: the definition lives in
   * the user's own home directory, and the project file only writes down a name. So they
   * **need no trust** — the command to run was typed into the global config by the user
   * themselves; the most an unfamiliar repo can do is name something they don't have, and
   * that's just one problem entry.
   */
  origin: "global" | "project" | "library"
  /** The file holding the definition; errors must be able to say which one */
  source: string
  /**
   * Hash of the definition as it stands in the file. An approval belongs to it and not to the
   * name: a later pull may put another command under the same name.
   *
   * ★ Taken before `${NAME}` is filled in, so no secret gets into the hash and a changed key
   *   doesn't ask again
   */
  fingerprint?: string
  /** The command line or address as it was written, ${NAME} and all: for showing, never for running */
  shown?: string
}

/**
 * The ones that couldn't be read. **Doesn't throw** — one broken config shouldn't keep the
 * whole program from starting
 */
export interface McpProblem {
  /** Which server, if we can tell; undefined if we can't (the whole file is broken) */
  name?: string
  source: string
  why: string
}

export interface McpConfigResult {
  servers: McpServerEntry[]
  problems: McpProblem[]
  /**
   * Names on the shelf that **weren't named this time**.
   *
   * It exists for one reason only: to make the "stored but not in effect" layer visible.
   * A shelf you can't browse is no different from no shelf — the user forgets what they
   * put on it, then writes the definition all over again in a second project.
   * (Same on the skills side; see SkillSet.library.)
   */
  shelf: string[]
}

/**
 * Merge the two configs.
 *
 * On a name clash **the project one wins** — the more specific one winning is the norm
 * for config systems, and the reverse would be hard to explain: the user clearly wrote one
 * in the repo, yet the invisible one in the home directory takes effect.
 *
 * The order is stable (sorted by name), because tool definitions are among the very
 * front of the prompt's cache prefix; one wobble in order and the whole prompt cache
 * misses (same as that note in tool/registry.ts).
 */
export function loadMcpConfig(input: {
  /** The global config's mcp.servers section. Parsed by config/config.ts and passed in */
  global?: Record<string, McpServerConfig>
  /**
   * The `mcp.library` section of the global config — **the shelf**: defined here, but not
   * connected.
   *
   * Same shape as the skills shelf, for the same reason: not every project needs every
   * server you've collected (one that connects to the production DB, one used only in a
   * particular client's repo), and the cost of "connect them in every project" is a pile of
   * tool definitions sent every turn + a pile of processes started for nothing. A project
   * that wants one names it with `use: ["name"]` in its own `.alfa/mcp.json`.
   */
  library?: Record<string, McpServerConfig>
  globalSource: string
  /** Repo root. Outside a repo (or without that file) only the global half applies */
  root?: string
  /** The current environment, for expanding ${NAME}. Tests can substitute it */
  env?: Record<string, string | undefined>
}): McpConfigResult {
  const problems: McpProblem[] = []
  const byName = new Map<string, McpServerEntry>()
  const env = input.env ?? process.env

  const take = (
    servers: Record<string, McpServerConfig>,
    origin: McpServerEntry["origin"],
    source: string,
  ): void => {
    for (const [name, raw] of Object.entries(servers)) {
      const checked = validate(name, raw, source)
      if (typeof checked === "string") {
        problems.push({ name, source, why: checked })
        continue
      }
      // One that isn't connected doesn't need its variables
      const expanded = checked.enabled === false ? checked : expand(checked, env)
      if (typeof expanded === "string") {
        problems.push({ name, source, why: expanded })
        continue
      }
      byName.set(name, { ...expanded, name, origin, source, fingerprint: fingerprint(checked), shown: shownAs(checked) })
    }
  }

  if (input.global) take(input.global, "global", input.globalSource)

  if (input.root) {
    const path = join(input.root, PROJECT_MCP_PATH)
    if (existsSync(path)) {
      const parsed = readProjectFile(path)
      if (typeof parsed === "string") problems.push({ source: path, why: parsed })
      else {
        /**
         * ★ Names first, definitions second — the order matters here.
         *
         * The ones the project defines itself (`servers`) still need trust, because they
         * carry a command to run. The ones named from the shelf (`use`) don't, because
         * that command was written by the user. On a clash `servers` wins: a project
         * that both names one and writes its own clearly wants the one it wrote — and
         * that one **does** go through trust, so there's no "bypass approval by naming"
         * route.
         */
        takeShelf(parsed.use, input.library, input.globalSource, path, take, problems)
        take(parsed.servers, "project", path)
      }
    }
  }

  const servers = [...byName.values()].toSorted((a, b) => a.name.localeCompare(b.name))
  const shelf = Object.keys(input.library ?? {})
    .filter((name) => !byName.has(name))
    .toSorted((a, b) => a.localeCompare(b))
  return { servers, problems, shelf }
}

/**
 * Take the ones named by `use: [...]` down off the shelf.
 *
 * ★ **Naming only, never defining** — this is the shelf layer's one and only safety
 *   argument. What appears in the project file is a string, not a command; what runs is
 *   decided by the config in the user's home directory. So the worst an unfamiliar repo
 *   can do is "name something you don't have", and that's just a one-line notice.
 */
function takeShelf(
  use: string[] | undefined,
  library: Record<string, McpServerConfig> | undefined,
  librarySource: string,
  projectPath: string,
  take: (servers: Record<string, McpServerConfig>, origin: McpServerEntry["origin"], source: string) => void,
  problems: McpProblem[],
): void {
  if (!use || use.length === 0) return
  for (const name of use) {
    const found = library?.[name]
    if (!found) {
      // Say plainly "not on the shelf" rather than "config is wrong": the most common
      // cause is a different machine, and the fix is adding a definition to the global
      // config, not editing this file in the repo
      problems.push({
        name,
        source: projectPath,
        why: `is named in "use" but there is no "${name}" in mcp.library — add it to ${librarySource}, or drop the name here`,
      })
      continue
    }
    take({ [name]: found }, "library", librarySource)
  }
}

/**
 * Reads only the project file. If the whole file is broken, returns a plain-language
 * sentence; never throws.
 */
function readProjectFile(path: string): { servers: Record<string, McpServerConfig>; use?: string[] } | string {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    return `could not be read (${(error as Error).message})`
  }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (error) {
    // Hand-editing this file is a supported use, so errors must be in plain words (same as
    // config/config.ts)
    return `is not valid JSON — ${(error as Error).message}`
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return `must be a JSON object`
  const servers = (data as { servers?: unknown }).servers
  const use = (data as { use?: unknown }).use
  // Either key may appear alone: a project that only names omits servers; one that only
  // defines its own omits use
  if (servers === undefined && use === undefined) return `has neither a "servers" nor a "use" key`
  if (servers !== undefined && (servers === null || typeof servers !== "object" || Array.isArray(servers))) {
    return `"servers" must be an object of name → definition`
  }
  if (use !== undefined && (!Array.isArray(use) || use.some((one) => typeof one !== "string"))) {
    return `"use" must be an array of names from mcp.library`
  }
  return {
    servers: (servers ?? {}) as Record<string, McpServerConfig>,
    ...(use ? { use: use as string[] } : {}),
  }
}

/**
 * One line saying what the definition starts or calls. It is what the user reads before
 * approving a server, so everything that decides what will run is there: `NODE_OPTIONS` alone
 * says nothing, its value names the script. Only what may be a key in plain text stays out.
 */
function shownAs(config: McpServerConfig): string {
  const named = (values: Record<string, string> = {}) => Object.entries(values).map(([name, value]) => {
    // A key's name, but the value is a program or a place
    if (!SECRET_NAME.test(name) || /askpass|path$|file$/i.test(name)) return `${name}=${value}`
    const variables = value.match(PLACEHOLDER)
    return variables ? `${name}: ${variables.join(" ")}` : name
  })
  const [what, more] = config.url === undefined
    ? [[config.command ?? "", ...(config.args ?? [])].join(" "), [...(config.cwd ? [`in ${config.cwd}`] : []), ...named(config.env)]]
    : [config.url, named(config.headers)]
  return (what + (more.length > 0 ? ` (${more.join(", ")})` : "")).replace(/(:\/\/)[^/\s@]*@/g, "$1…@")
}

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((one) => typeof one === "string")

function stringMap(value: unknown, key: string): string | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `"${key}" must be an object of NAME → value`
  for (const [name, one] of Object.entries(value)) if (typeof one !== "string") return `"${key}.${name}" must be a string`
  return undefined
}

/** What other agents write into "type". The older transport of the same purpose is not spoken here */
const HTTP_TYPES = ["http", "streamable-http", "streamableHttp"]

/** Whether one definition is itself valid. A returned string is "what's wrong". */
function validate(name: string, raw: unknown, source: string): McpServerConfig | string {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "must be an object"
  const value = raw as Record<string, unknown>
  const { type, command, args, env, cwd, url, headers, tools, timeout, enabled } = value
  if (type === "sse") return `"type": "sse" is the older transport, which alfa does not speak — most servers offer streamable HTTP too, usually under /mcp`
  if (type !== undefined && type !== "stdio" && !HTTP_TYPES.includes(type as string)) return `"type" must be "stdio" or "http"`
  if (command !== undefined && url !== undefined) return `has both a "command" and a "url" — a server is one or the other`
  // Only switches off a server of the same name from further out, e.g. a global one in this project
  if (enabled === false && command === undefined && url === undefined) return { enabled: false }
  if (command === undefined && url === undefined) {
    return `needs a "command" (the executable to run) or a "url" (the address to call) — ${source} defines ${name} without either`
  }
  if (enabled !== undefined && typeof enabled !== "boolean") return `"enabled" must be true or false`
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0 || timeout > 1_800)) {
    return `"timeout" must be a number of seconds, at most 1800`
  }
  if (tools !== undefined) {
    if (tools === null || typeof tools !== "object" || Array.isArray(tools)) return `"tools" must be an object with "include" and/or "exclude"`
    for (const [key, list] of Object.entries(tools)) {
      if (key !== "include" && key !== "exclude") return `"tools.${key}" is unknown — use "include" and "exclude"`
      if (!isStringArray(list)) return `"tools.${key}" must be an array of tool names`
    }
  }
  const common = {
    ...(tools ? { tools: tools as NonNullable<McpServerConfig["tools"]> } : {}),
    ...(typeof timeout === "number" ? { timeout } : {}),
    ...(typeof enabled === "boolean" ? { enabled } : {}),
  }

  if (url !== undefined) {
    if (type === "stdio") return `"type" is "stdio", which needs a "command", not a "url"`
    if (typeof url !== "string" || url.trim().length === 0) return `"url" must be a string`
    for (const key of ["args", "env", "cwd"]) if (value[key] !== undefined) return `"${key}" belongs to a server with a "command", not one with a "url"`
    const wrong = stringMap(headers, "headers")
    if (wrong) return wrong
    for (const header of Object.keys(headers ?? {})) if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header)) return `"${header}" is not a valid header name`
    return { url: url.trim(), ...(headers ? { headers: headers as Record<string, string> } : {}), ...common }
  }

  if (HTTP_TYPES.includes(type as string)) return `"type" is "${String(type)}", which needs a "url", not a "command"`
  if (typeof command !== "string" || command.trim().length === 0) return `"command" must be the executable to run`
  if (headers !== undefined) return `"headers" belong to a server with a "url", not one with a "command"`
  if (args !== undefined && !isStringArray(args)) return `"args" must be an array of strings`
  if (cwd !== undefined && typeof cwd !== "string") return `"cwd" must be a string`
  const wrong = stringMap(env, "env")
  if (wrong) return wrong
  return {
    command,
    ...(args ? { args: args as string[] } : {}),
    ...(env ? { env: env as Record<string, string> } : {}),
    ...(typeof cwd === "string" ? { cwd } : {}),
    ...common,
  }
}

/** Everything but whether it is switched on, which of its tools are offered and how long a call may take */
function fingerprint(config: McpServerConfig): string {
  const runs: Record<string, unknown> = { ...config }
  for (const key of ["enabled", "tools", "timeout"]) delete runs[key]
  const sorted = (value: unknown): unknown =>
    value === null || typeof value !== "object" || Array.isArray(value) ? value : Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([key, one]) => [key, sorted(one)]))
  return createHash("sha256").update(JSON.stringify(sorted(runs))).digest("hex")
}

/** Checked once the variables are in: `${HOST}/mcp` is a fine thing to write */
function badUrl(url: string): string | undefined {
  // The value itself stays out of the message, it may hold a token by now
  let parsed: URL
  try { parsed = new URL(url) } catch { return `"url" is not a valid address` }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return `"url" must start with http:// or https://`
  if (parsed.username || parsed.password) return `"url" must not carry a user name or password — put them into "headers"`
  return undefined
}

const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g
const SECRET_NAME = /token|key|secret|pass|auth|credential|cookie/i

/**
 * Expand `${NAME}`.
 *
 * ── Why it's a must ──
 * Almost every server needs a token, and the project's config **goes into git**. Without
 * this, the user has only two options: write the key into the repo in plain text, or skip
 * project-level config.
 *
 * ── Why a missing variable is an **error** and not an empty string ──
 * An empty string lets the server start normally, then fail on the first call with an
 * auth error that has nothing to do with the cause. Saying "${GITHUB_TOKEN} isn't set"
 * here is far cheaper.
 */
function expand(
  config: McpServerConfig,
  env: Record<string, string | undefined>,
): McpServerConfig | string {
  const missing = new Set<string>()
  const one = (text: string, secret = false): string =>
    text.replace(PLACEHOLDER, (whole, name: string) => {
      const value = env[name]
      if (value === undefined) {
        missing.add(name)
        return whole
      }
      // A server's error text can repeat what it was sent
      if (secret || SECRET_NAME.test(name)) registerSecret(value)
      return value
    })

  const result: McpServerConfig = {
    ...config,
    ...(config.command !== undefined ? { command: one(config.command) } : {}),
    ...(config.url !== undefined ? { url: one(config.url) } : {}),
    ...(config.headers
      ? { headers: Object.fromEntries(Object.entries(config.headers).map(([key, value]) => {
          const full = one(value, true)
          if (SECRET_NAME.test(key)) registerSecret(full.replace(/^(Bearer|Basic|Token)\s+/i, ""))
          return [key, full]
        })) }
      : {}),
    ...(config.args ? { args: config.args.map((arg) => one(arg)) } : {}),
    ...(config.env
      ? { env: Object.fromEntries(Object.entries(config.env).map(([key, value]) => [key, one(value)])) }
      : {}),
    ...(config.cwd ? { cwd: one(config.cwd) } : {}),
  }
  if (missing.size > 0) {
    const names = [...missing].join(", ")
    return `refers to ${names}, which ${missing.size > 1 ? "are" : "is"} not set in this environment`
  }
  for (const [name, value] of Object.entries(result.headers ?? {})) {
    if (/[\r\n\0]/.test(value)) return `the value of the header "${name}" has a line break in it`
  }
  return (result.url !== undefined && badUrl(result.url)) || result
}
