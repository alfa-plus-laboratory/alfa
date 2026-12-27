/**
 * Which files a search leaves out because they may hold secrets.
 *
 * The same names for which `read` asks (permission/rules.ts), plus the places in a home
 * directory whose names say nothing. A search looks at thousands of files, so the patterns
 * are compiled once here instead of once per file and rule.
 */
import { DEFAULTS } from "../permission/rules.ts"
import { ACCOUNT_SECRETS } from "../permission/auto/secrets.ts"

let groups: Array<{ secret: boolean; pattern: RegExp }> | undefined

/** Neighbouring rules with the same outcome become one expression; the last match wins */
function compiled(): NonNullable<typeof groups> {
  if (groups) return groups
  groups = []
  for (const rule of DEFAULTS) {
    if (rule.permission !== "read") continue
    const secret = rule.action !== "allow", source = rule.pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")
    const last = groups.at(-1)
    if (last?.secret === secret) last.pattern = new RegExp(`${last.pattern.source}|^${source}$`, "s")
    else groups.push({ secret, pattern: new RegExp(`^${source}$`, "s") })
  }
  return groups.reverse()
}

/** @param path relative or absolute, with `/` */
export function isSecretName(path: string): boolean {
  // Where names ignore case, .ENV opens .env
  const name = path.toLowerCase()
  return compiled().find((group) => group.pattern.test(name))?.secret === true || ACCOUNT_SECRETS.test(name)
}
