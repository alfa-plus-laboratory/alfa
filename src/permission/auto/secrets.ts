/**
 * Which paths hold secrets, for auto mode.
 *
 * Reading one isn't forbidden — a user debugging a database connection may well need
 * `.env` read — but it means the secret goes into the conversation and on to the model
 * provider, so it is never on the fast path: the classifier scores it (leak 2) and the
 * policy lets it through when the task clearly needs it.
 *
 * ★ Two lists, because the default table (rules.ts) only knows file *names* inside a
 *   workspace (`*.env`, `*.pem`, `*id_rsa*` …) while auto mode reaches the whole account,
 *   where secrets live at well-known *locations* whose names say nothing: `~/.npmrc`,
 *   `~/.config/gh/hosts.yml`, `~/.kube/config`. Commit bec5743 removed the hard list
 *   that used to catch those, and `head ~/.aws/credentials` then ran without any review
 *   at all; this is what replaces it for auto.
 *
 * alfa's own config and data directories count too (auth.json holds every provider key;
 * the session database holds whatever was ever pasted), except tool-output, which is
 * where long command output is saved for the agent to read back.
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { canonicalPath, within } from "../../fs/guard.ts"
import { configDir, dataDir } from "../../util/xdg.ts"
import { DEFAULTS } from "../rules.ts"
import { compile } from "../wildcard.ts"

export const ACCOUNT_SECRETS = new RegExp([
  /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.azure|\.password-store|\.config\/gcloud|\.local\/share\/keyrings|Library\/Keychains)(?:\/|$)/,
  /(?:^|\/)(?:\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.pgpass|\.my\.cnf|\.vault-token|\.config\/gh\/hosts\.yml|\.docker\/config\.json|\.kube\/config|\.codex\/auth\.json)$/,
  /(?:^|\/)\.[a-z_]*_history$/,
  // A program's environment holds the keys it was started with
  /^\/proc\/[^/]+\/(?:task\/[^/]+\/)?(?:environ|mem|fd|root|cwd)(?:\/|$)/,
  /^\/etc\/(?:g?shadow-?|sudoers(?:\.d)?(?:\/.*)?)$/,
].map((each) => each.source).join("|"), "i")

/** The default rules about reading, the last one first. Neighbours with the same answer are one expression: a search asks about thousands of files */
const NAMES = DEFAULTS.filter((rule) => rule.permission === "read").reduce<Array<{ secret: boolean; sources: string[] }>>((groups, rule) => {
  const secret = rule.action !== "allow", { source } = compile(rule.pattern)
  if (groups.at(-1)?.secret === secret) groups.at(-1)!.sources.push(source)
  else groups.push({ secret, sources: [source] })
  return groups
}, []).map(({ secret, sources }) => ({ secret, pattern: new RegExp(sources.join("|"), "s") })).reverse()

/** By the default rules alone, without looking at the disk */
function askedByName(path: string): boolean {
  return NAMES.find((each) => each.pattern.test(path))?.secret === true
}

/** For files that are certainly no symlinks, when there are many of them */
export function hasSecretName(path: string): boolean {
  const folded = path.toLowerCase()
  return askedByName(path) || ACCOUNT_SECRETS.test(path) || (folded !== path && askedByName(folded))
}

/**
 * @param path Workspace-relative or absolute (as permission patterns are), or a shell
 *   argument; `~` is expanded. Relative paths resolve against `base` for the location
 *   checks.
 */
export function isSecretPath(path: string, base: string): boolean {
  const expanded = path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path
  const absolute = resolve(base, expanded)
  // ★ Both spellings: a symlink in the workspace named `notes.txt` that points at
  //   ~/.ssh/id_ed25519 is only caught on the resolved side. And both cases: on macOS
  //   and Windows `.ENV` opens `.env`, while the patterns are written in lower case. On
  //   a case-sensitive system the folded check only errs toward review
  return [...new Set([absolute, canonicalPath(absolute)])].some((candidate) => hasSecretName(candidate) || ownFile(candidate) || ownFile(candidate.toLowerCase(), true))
}

/**
 * For the files of a project that alfa loads without a question: a link in the repository may
 * lead to something the read tool would ask about.
 */
export function leadsAway(path: string, root: string): boolean {
  return !within(canonicalPath(path), canonicalPath(root)) || isSecretPath(path, root)
}

/** alfa's keys and sessions; the saved tool output is there to be read back */
function ownFile(absolute: string, folded = false): boolean {
  const fold = (path: string) => (folded ? path.toLowerCase() : path)
  if (ownPlaces(configDir()).some((config) => within(absolute, fold(config)))) return true
  const data = ownPlaces(dataDir()).map(fold)
  return data.some((dir) => within(absolute, dir)) && !data.some((dir) => within(absolute, join(dir, "tool-output")))
}

const places = new Map<string, string[]>()

/** The folder under its own name and where it really is */
function ownPlaces(dir: string): string[] {
  let known = places.get(dir)
  // Not kept while it isn't there: it may yet become a link
  if (!known) {
    known = [...new Set([dir, canonicalPath(dir)])]
    if (existsSync(dir)) places.set(dir, known)
  }
  return known
}
