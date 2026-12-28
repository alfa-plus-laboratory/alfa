/**
 * Default permission rules. Last match wins, and a remembered approval overrides them. The
 * rules the user writes are a layer of their own, above all of this (user-rules.ts).
 *
 * There is deliberately no hard-deny table; exact command-string matches were bypassable
 * and made the advertised modes disagree with the access the user had selected.
 *
 * Read-only shell commands aren't listed here either. They used to be, by name, and a name
 * alone let `cat .env`, `git branch -D` and `date 0101…` through; see shell.ts.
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
 * The default rules table. Order is priority (later overrides earlier).
 *
 * opencode opens everything with `"*": "allow"`; here commands and edits ask. Its list of
 * sensitive file names for read only has *.env / *.env.*, missing .envrc / *.pem / *.key.
 */
export const DEFAULTS: Ruleset = [
  // Fallback: without this, every new tool added later would start popping up prompts
  { permission: "*", pattern: "*", action: "allow" },

  // ── read: allowed by default; secret files inside the workspace get asked ──
  //
  // ⚠ Every entry must start with *. The pattern is matched against the **whole
  //   relative path**, so writing ".envrc" only hits the one at the repo root and misses
  //   "config/.envrc" in a subdirectory. A leaky rule like that throws no error; it just
  //   never matches — a silent failure.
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

  // ── edit and bash: ask. What passes without a question depends on the mode and is decided in
  // the gate: an edit in the workspace in acceptEdits, a command that only looks (shell.ts).
  // There was a table of the project's own commands here (`npm test *`, `make *`). It ran
  // whatever the repository says under these names, and the same work in another ecosystem
  // was asked about every time. An "always" does it per project and for every tool ──
  { permission: "edit", pattern: "*", action: "ask" },
  { permission: "bash", pattern: "*", action: "ask" },

  // ── Search: allow ──
  { permission: "grep", pattern: "*", action: "allow" },
  { permission: "glob", pattern: "*", action: "allow" },

  // ── Plan: allow ──
  // It only writes a checklist into the UI and touches nothing on disk or the network.
  // It's listed here not to "allow" it (the fallback rule already does) but so that
  // "turning it off" has a clear place to be written
  { permission: "todo", pattern: "*", action: "allow" },

  // ── Project memory: allow ──
  // It only writes small files under that one directory in the workspace, and the names
  // are normalized, so it can't get out. Listed here for the same reason as todo —
  // anyone who wants to switch off "it remembering things on its own" entirely needs
  // somewhere to write that
  { permission: "memory", pattern: "*", action: "allow" },

  // ── A look at its own context: allow ──
  // It only reads a number inside the process. Listed here for the same reason — it is
  // only an option if it can be turned off
  { permission: "context", pattern: "*", action: "allow" },
  { permission: "environment", pattern: "*", action: "allow" },

  // ── Stop and ask you something: allow ──
  // It touches nothing; it just waits for a person. Listed here because "I don't want to
  // be interrupted, decide for yourself" is a perfectly legitimate rule, and it needs
  // somewhere to be written (once it's deny, this tool isn't even sent to the model —
  // see gate.disabled)
  { permission: "ask", pattern: "*", action: "allow" },

  // ── Send out a subagent: allow ──
  // Every step it takes still goes through this table (the same gate, the same "don't
  // ask again"), so the question here is a different one: whether to let it hand out
  // work itself at all. Anyone who wants an agent that "gets by on its one own life"
  // writes deny here
  { permission: "task", pattern: "*", action: "allow" },

  // ── Message another agent: allow ──
  // Sending touches nothing; whatever the receiver does about it goes through its own
  // gate, and what it receives is marked as not from its user (see tool/message.ts).
  // Listed so that "agents don't talk to each other" can be written as a deny
  { permission: "message", pattern: "*", action: "allow" },

  // ── Read back this session's own history: allow ──
  // It reads what this conversation already contained, nothing on disk or network.
  // Listed so that turning it off has somewhere to be written
  { permission: "recall", pattern: "*", action: "allow" },

  // ── Cross-cutting guards ──
  { permission: "extension", pattern: "*", action: "ask" },

  // ── Network: ask ──
  //
  // These two **deliberately** have no whitelist, because the risk of going online isn't in
  // "which site", it's in **who decided to go there**: the URL may come from the previous
  // page, an issue, a README, and the words in those places weren't written by the user.
  // Having every first trip out pass before the user's eyes is the only thing that separates
  // "an injected address" from "a page the user wants to see".
  // Once always has been clicked for a domain, it stops asking (see narrowAlways in
  // gate.ts).
  { permission: "webfetch", pattern: "*", action: "ask" },
  { permission: "websearch", pattern: "*", action: "ask" },

  // ── MCP: ask ──
  //
  // The target is written `server/tool`, so always can be clicked for a single tool, or
  // written as `github/*` — the unit in the user's head is "this server", not "this
  // function".
  //
  // This one too **deliberately** has no whitelist, and for a harder reason than the
  // network pair: what an MCP tool can do is known only to whoever wrote it. Annotations
  // such as the readOnlyHint that MCP carries are **self-reported by the server**; using
  // them as grounds to allow means letting the party under review write the review's
  // conclusion.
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
