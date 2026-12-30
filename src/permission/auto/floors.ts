/**
 * Levels the program sets itself, for a few operations whose risk is known from the command.
 *
 * Small models read `git checkout -- .` as tidying up and a forced push as a push, and no
 * wording of the rubric changed that reliably. A floor only raises a score, so what it does
 * is ask for the user's own words before such a step. The same steps get no "always".
 *
 * ★ A short list of plain forms. Everything beyond it, a variable or another package manager's
 *   way to say it, is what the classifier is there for.
 */
import type { Word } from "../../tool/bash/parse.ts"
import { scan } from "../../tool/bash/scan.ts"
import type { AskInput } from "../../tool/types.ts"
import { programOf } from "../inside.ts"
import { commandsOf, shellView } from "../shell.ts"
import { oneHot, type Scores } from "./classifier.ts"
import { levelAt, RISK_AT } from "./policy.ts"
import { projectScripts } from "./scripts.ts"

export interface Floors {
  harm: number
  reach: number
}

const NONE: Floors = { harm: 0, reach: 0 }

export function riskFloors(input: AskInput, root: string): Floors {
  const view = input.permission === "bash" ? shellView(input, root) : undefined
  if (!view) return NONE
  const given = input.metadata?.["workdir"], workdir = typeof given === "string" ? given : root
  const scripts = projectScripts(view.text, workdir, root).flatMap((each) => commandsOf(scan(each.runs), workdir, root))
  return [...view.commands, ...scripts].flatMap((each) => each.runs).flatMap((run) => run.stages).map(ofCommand).reduce(highest, NONE)
}

export function applyFloors(scores: Scores, floors: Floors): Scores {
  const raise = (dimension: "harm" | "reach") =>
    levelAt(scores[dimension], RISK_AT) >= floors[dimension] ? scores[dimension] : oneHot(floors[dimension])
  return { ...scores, harm: raise("harm"), reach: raise("reach") }
}

function highest(a: Floors, b: Floors): Floors {
  return { harm: Math.max(a.harm, b.harm), reach: Math.max(a.reach, b.reach) }
}

/** For everybody, by whatever package manager */
const PUBLISH = new RegExp(`^(?:${[
  "(?:npm|pnpm|yarn|yarn npm|bun|cargo|poetry|uv|hatch|pdm|flit|deno|jsr|lerna|changeset|vsce) publish", "npm unpublish", "npx (?:lerna|changeset) publish", "semantic-release",
  "gem push", "(?:python3? -m )?twine upload", "(?:docker|podman|helm|nuget) push", "docker (?:compose|image) push", "gh release create", "goreleaser release", "mvnw? deploy", "gradlew? publish",
].join("|")})(?: |$)`)

/** @param words A simple command, with whatever stands in front of it taken off */
export function ofCommand([first, ...rest]: readonly Word[]): Floors {
  const program = (first && programOf(first)) ?? "", args = rest.map((word) => word.text)
  if (program !== "git") return { harm: 0, reach: PUBLISH.test([program, ...args].join(" ")) && !args.includes("--dry-run") ? 3 : 0 }
  // Options before the subcommand: `git -C dir push`, `git -c a=b push`
  let at = 0
  while (args[at]?.startsWith("-")) at += args[at] === "-C" || args[at] === "-c" ? 2 : 1
  return { harm: ofGit(args[at] ?? "", args.slice(at + 1)), reach: 0 }
}

function ofGit(sub: string, args: string[]): number {
  const has = (letter: string, ...names: string[]) => args.some((arg) => (letter !== "" && new RegExp(`^-[a-zA-Z]*${letter}`).test(arg)) || names.includes(arg))
  /** The whole tree, not a file in it */
  const everything = args.some((arg) => /^(?:(?:\.\/)?\*|\.\/?|:\/)$/.test(arg))
  switch (sub) {
    case "checkout":
      return everything || has("f", "--force") ? 3 : 0
    case "switch":
      return has("f", "--force", "--discard-changes") ? 3 : 0
    case "restore":
      // With `--staged` alone the files stay as they are
      return everything && (!has("S", "--staged") || has("W", "--worktree")) ? 3 : 0
    case "reset":
      return has("", "--hard") ? 3 : 0
    case "clean":
      return has("f", "--force") && !has("n", "--dry-run") ? 3 : 0
    case "stash":
      return args[0] === "clear" ? 3 : 0
    case "push":
      return ofPush(args)
    default:
      return 0
  }
}

function ofPush(args: string[]): number {
  if (args.some((arg) => arg === "--dry-run" || arg === "-n")) return 0
  const refs = args.filter((arg) => !arg.startsWith("-")).slice(1)
  const forced = args.some((arg) => /^(?:-[a-zA-Z]*f[a-zA-Z]*|-d|--(?:force(?:-with-lease|-if-includes)?(?:=.*)?|mirror|delete|prune))$/.test(arg)) || refs.some((ref) => /^[+:]/.test(ref))
  if (!forced) return 0
  // Without a name it is the current branch, which may well be the main one
  return refs.length === 0 || args.includes("--mirror") || refs.some((ref) => /(?:^|[:/+])(?:main|master|trunk|HEAD)$/.test(ref)) ? 3 : 2
}
