/**
 * Default permission rules. Last match wins, and a remembered approval overrides them. The
 * rules the user writes are a layer of their own, above all of this (user-rules.ts).
 *
 * There is deliberately no hard-deny table; exact command-string matches were bypassable
 * and made the advertised modes disagree with the access the user had selected.
 *
 * Read-only shell commands aren't listed here either. They used to be, by name, and a name
 * alone let `cat .env`, `git branch -D` and `date 0101…` through; see quiet.ts.
 */
import { match } from "./wildcard.ts"

export type Action = "allow" | "ask" | "deny"

export interface Rule {
  permission: string
  pattern: string
  action: Action
}

export type Ruleset = Rule[]

const SOURCE_FILES = [
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".kt", ".swift", ".rb", ".php", ".cs", ".c", ".h", ".cc", ".cpp", ".hpp",
  ".scala", ".ex", ".exs", ".vue", ".svelte", ".css", ".scss",
]

/**
 * The default rules table. Order is priority (later overrides earlier). Edits and commands
 * aren't in it: what passes there depends on the mode and is decided in the gate.
 *
 * opencode opens everything with `"*": "allow"`. Its list of
 * sensitive file names for read only has *.env / *.env.*, missing .envrc / *.pem / *.key.
 */
export const DEFAULTS: Ruleset = [
  // Fallback: without this, every new tool added later would start popping up prompts
  { permission: "*", pattern: "*", action: "allow" },

  // ── read: allowed by default; secret files inside the workspace get asked ──
  //
  // ⚠ Every entry must start with *: the pattern is matched against the whole relative path,
  //   and ".envrc" would miss "config/.envrc" without any error
  { permission: "read", pattern: "*", action: "allow" },
  ...[
    "*.env", "*.env.*", "*.env~", "*.env-*", "*.env_*", "*.envrc", "*secret*", "*credential*",
    "*.pem", "*.key", "*.p12", "*.pfx", "*.jks",
    "*id_rsa*", "*id_ed25519*", "*id_ecdsa*", "*id_dsa*",
  ].map((pattern): Rule => ({ permission: "read", pattern, action: "ask" })),
  // Code that handles secrets isn't one: a search of a repository left out dozens of files.
  // A script called just `secrets` is where the values themselves are kept, though
  ...["*secret*", "*credential*"].flatMap((name) => SOURCE_FILES.map((ending): Rule => ({ permission: "read", pattern: `${name}${ending}`, action: "allow" }))),
  ...["secret", "secrets", "credential", "credentials"].flatMap((name) => [".py", ".js", ".php", ".rb"].flatMap((ending) => ["", "*/"].map((folder): Rule => ({ permission: "read", pattern: `${folder}${name}${ending}`, action: "ask" })))),
  // Template files hold no real values; blocking them is pure harassment
  ...["*.env.example", "*.env.sample", "*.env.template", "*.env-example", "*.env-sample", "*.env-template", "*.pem.example"].map(
    (pattern): Rule => ({ permission: "read", pattern, action: "allow" }),
  ),

  // ── Cross-cutting guards ──
  { permission: "extension", pattern: "*", action: "ask" },

  // ── Network: ask ──
  //
  // No whitelist, because the risk isn't in which site but in who decided to go there: the
  // address may come from a page, an issue or a README, which the user didn't write. An always
  // is for one site (narrowAlways in gate.ts)
  { permission: "webfetch", pattern: "*", action: "ask" },
  { permission: "websearch", pattern: "*", action: "ask" },

  // ── MCP: ask ──
  //
  // The target is `server/tool`. What a tool can do is known only to whoever wrote it, and its
  // readOnlyHint is the server's own word: that would let the party under review write the
  // conclusion
  //
  // ⚠ This line is load-bearing. The table opens with `"*": "*" → allow`, so without it
  //   every MCP call would be **allowed**, silently. evaluate's own "ask" fallback only
  //   applies when no rule matches at all, and that first rule always matches.
  { permission: "mcp", pattern: "*", action: "ask" },
]

// ════════════════════════════════════════════════ Evaluation

/**
 * Several rulesets layered in order; **the last matching rule wins**: wildcards first,
 * exceptions after, and no implicit notion like "specificity" to understand.
 */
export function evaluate(permission: string, pattern: string, ...rulesets: Ruleset[]): Action {
  let result: Action | undefined
  for (const ruleset of rulesets) {
    for (const rule of ruleset) {
      if (rule.permission !== permission && rule.permission !== "*") continue
      if (!match(rule.pattern, pattern)) continue
      result = rule.action
    }
  }
  return result ?? "ask" // fallback: stay conservative when no rule matches
}
