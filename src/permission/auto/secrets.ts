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
import { join, relative, resolve, sep } from "node:path"
import { canonicalPath, plainPath, within } from "../../fs/guard.ts"
import { configDir, dataDir } from "../../util/xdg.ts"
import { DEFAULTS } from "../rules.ts"
import { compile } from "../wildcard.ts"

export const ACCOUNT_SECRETS = new RegExp([
  /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.azure|\.password-store|\.config\/gcloud|\.local\/share\/keyrings|Library\/Keychains)(?:\/|$)/,
  /(?:^|\/)(?:\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.pgpass|\.my\.cnf|\.vault-token|\.config\/gh\/hosts\.yml|\.docker\/config\.json|\.kube\/config|\.codex\/auth\.json)$/,
  // Where Windows has them
  /(?:^|\/)(?:_netrc|AppData\/Roaming\/(?:GitHub CLI\/hosts\.yml|gcloud(?:\/.*)?))$/,
  /(?:^|\/)(?:\.[a-z_]*_history|ConsoleHost_history\.txt)$/,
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

/**
 * What a name must contain for any of those rules to ask, in one expression: a search tests
 * every file of a repository, and nearly all of them end here
 */
const ANY_NAME = new RegExp(DEFAULTS.filter((rule) => rule.permission === "read" && rule.action !== "allow")
  .map((rule) => compile(rule.pattern).source.replace(/^\^\.\*/, "").replace(/\.\*\$$/, "")).join("|"), "s")

/** By the default rules alone, without looking at the disk */
function askedByName(path: string): boolean {
  return NAMES.find((each) => each.pattern.test(path))?.secret === true
}

/** For files that are certainly no symlinks, when there are many of them */
export function hasSecretName(name: string): boolean {
  const path = plainPath(name), folded = path.toLowerCase()
  return ACCOUNT_SECRETS.test(path) || (ANY_NAME.test(folded) && (askedByName(path) || (folded !== path && askedByName(folded))))
}

/**
 * @param path Workspace-relative or absolute (as permission patterns are), or a shell
 *   argument; `~` is expanded. Relative paths resolve against `base` for the location
 *   checks.
 * @param real Where the file really is, if the caller knows; asking the disk takes longer
 *   than everything else here
 */
export function isSecretPath(path: string, base: string, real?: string): boolean {
  const absolute = resolve(base, path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path), place = real ?? canonicalPath(absolute)
  // ★ Both spellings: a symlink in the workspace named `notes.txt` that points at
  //   ~/.ssh/id_ed25519 is only caught on the resolved side. And both cases: on macOS
  //   and Windows `.ENV` opens `.env`, while the patterns are written in lower case. On
  //   a case-sensitive system the folded check only errs toward review
  const isSecret = (each: string) => ownFile(each) || (hasSecretName(each) && (ACCOUNT_SECRETS.test(plainPath(each)) || hasSecretName(belowBase(each, base))))
  return isSecret(absolute) || (place !== absolute && isSecret(place))
}

/**
 * Whoever works in `~/code/secret-santa` has a project of that name: without this, every text
 * file in it was a secret, its AGENTS.md too. A folder called just `secrets` is one.
 */
function belowBase(path: string, base: string): string {
  const home = [resolve(base), canonicalPath(base)].find((each) => within(path, each))
  return home === undefined || /(?:^|\/)\.?(?:secrets?|credentials?)(?:\/|$)/i.test(plainPath(home)) ? path : path.slice(home.length)
}

/**
 * For the files of a project that alfa loads without a question: a link in the repository may
 * lead to something the read tool would ask about.
 */
export function leadsAway(path: string, root: string): boolean {
  const real = canonicalPath(path), home = canonicalPath(root)
  if (!within(real, home)) return true
  // Without a link it is the file it says it is, and a skill may be called secret-scan
  return real !== join(home, relative(root, path)) && isSecretPath(real, home)
}

/** alfa's keys and sessions; the saved tool output is there to be read back */
function ownFile(absolute: string): boolean {
  const { closed, open } = ownPlaces(), path = absolute.toLowerCase() + sep
  return closed.some((dir) => path.startsWith(dir)) && !open.some((dir) => path.startsWith(dir))
}

let places: { key: string; until: number; closed: string[]; open: string[] } | undefined

/** The folders in lower case with a separator behind them, each under its own name and where it really is */
function ownPlaces(): { closed: string[]; open: string[] } {
  const { XDG_CONFIG_HOME, XDG_DATA_HOME, HOME } = process.env, key = [XDG_CONFIG_HOME, XDG_DATA_HOME, HOME].join("\0")
  if (places?.key !== key || performance.now() > places.until) {
    const both = (dir: string) => [...new Set([resolve(dir), canonicalPath(dir)])].map((each) => each.toLowerCase() + sep)
    const config = configDir(), data = dataDir()
    // While one isn't there, only for a moment: it may yet become a link
    const until = existsSync(config) && existsSync(data) ? Infinity : performance.now() + 1_000
    places = { key, until, closed: [...both(config), ...both(data)], open: both(join(data, "tool-output")) }
  }
  return places
}
